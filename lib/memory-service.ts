// lib/memory-service.ts
// High-level memory orchestration: retrieve long-term memories for prompt injection.

import type { MemoryConfig, MemoryEntry } from "./memory-types";
import { loadMemoryEntriesByType } from "./memory-storage";
import { loadUserIdentities, resolveAuxiliaryApiConfig } from "./settings-storage";
import { doesCharacterKnowUserAliases } from "./identity-knowledge";
import { getUserIdentityMembers, resolveUserIdentityRootId } from "./user-identity-group";
import { generateEmbedding, resolveEmbeddingModel, cosineSimilarity } from "./memory-embedding";
import { estimateTokens } from "./token-counter";
import { getCharacterIdentityMembers } from "./character-identity";

/**
 * Retrieve relevant long-term memories for prompt injection.
 * Strategy:
 *   1. Total tokens <= longTermTokenBudget → return all
 *   2. Over budget + embedding API configured → vector-rank, fill until budget
 *   3. Over budget + no embedding → time-sorted (newest first), fill until budget
 * Embedding API is resolved from auxiliary binding (global, not per-character).
 */
export async function retrieveMemoriesForPrompt(
    characterId: string,
    currentContext: string,
    config: MemoryConfig,
    userIdentityId?: string,
): Promise<MemoryEntry[]> {
    const longTermEntries = await loadIdentityMemoryEntries(characterId, "long_term", userIdentityId);
    if (longTermEntries.length === 0 || !currentContext.trim()) return [];

    const budget = config.longTermTokenBudget;

    // Calculate total tokens for all entries
    let totalTokens = 0;
    for (const entry of longTermEntries) {
        totalTokens += estimateTokens(entry.content) + 4;
    }

    // Strategy 1: all fit within budget → return all
    if (totalTokens <= budget) {
        return longTermEntries;
    }

    // Strategy 2: vector recall enabled + embedding API configured → vector search, fill by relevance
    const embeddingApiConfig = config.vectorRecallEnabled ? resolveAuxiliaryApiConfig("embeddingApiConfigId") : null;
    if (embeddingApiConfig && resolveEmbeddingModel(embeddingApiConfig)) {
        const queryEmbedding = await generateEmbedding(currentContext, embeddingApiConfig);
        if (queryEmbedding) {
            const withEmbeddings = longTermEntries.filter(m => m.embedding && m.embedding.length > 0);
            if (withEmbeddings.length > 0) {
                const scored = withEmbeddings.map(entry => ({
                    entry,
                    score: cosineSimilarity(queryEmbedding, entry.embedding!),
                }));
                scored.sort((a, b) => b.score - a.score);
                return fillByBudget(scored.map(s => s.entry), budget);
            }
        }
    }

    // Strategy 3: no embedding support → newest first, fill by budget
    const sorted = [...longTermEntries].sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
    return fillByBudget(sorted, budget);
}

export async function retrieveCoreMemoriesForPrompt(
    characterId: string,
    config: MemoryConfig,
    userIdentityId?: string,
): Promise<MemoryEntry[]> {
    const coreEntries = await loadIdentityMemoryEntries(characterId, "core", userIdentityId);
    if (coreEntries.length === 0) return [];

    const sorted = [...coreEntries].sort((a, b) => {
        const aActive = a.metadata?.active ? 1 : 0;
        const bActive = b.metadata?.active ? 1 : 0;
        if (aActive !== bActive) return bActive - aActive;
        const aDate = String(a.metadata?.eventDate ?? a.updatedAt ?? a.createdAt);
        const bDate = String(b.metadata?.eventDate ?? b.updatedAt ?? b.createdAt);
        return bDate.localeCompare(aDate);
    });

    return fillByBudget(sorted, config.coreMemoryTokenBudget);
}

async function loadAllIdentityMemoryEntries(
    characterId: string,
    type: "long_term" | "core",
): Promise<MemoryEntry[]> {
    const memberIds = getCharacterIdentityMembers(characterId).map(member => member.id);
    const groups = await Promise.all(memberIds.map(id => loadMemoryEntriesByType(id, type)));
    const unique = new Map<string, MemoryEntry>();
    for (const entry of groups.flat()) unique.set(entry.id, entry);
    return Array.from(unique.values());
}

async function loadIdentityMemoryEntries(
    characterId: string,
    type: "long_term" | "core",
    userIdentityId?: string,
): Promise<MemoryEntry[]> {
    return filterMemoryEntriesForUser(
        await loadAllIdentityMemoryEntries(characterId, type),
        characterId,
        userIdentityId,
    );
}

/**
 * The same real character remembers relationships with multiple independent USER
 * accounts. These entries are injected as private backstage knowledge with strict
 * ownership labels, never as the current conversation's history.
 */
export async function retrieveBackstageMemoriesForPrompt(
    characterId: string,
    config: MemoryConfig,
    currentUserIdentityId?: string,
): Promise<MemoryEntry[]> {
    if (!currentUserIdentityId) return [];

    const identities = loadUserIdentities();
    const currentRootId = resolveUserIdentityRootId(currentUserIdentityId, identities);
    const aliasesKnown = doesCharacterKnowUserAliases(characterId, currentUserIdentityId);
    const currentVisibleOwners = aliasesKnown
        ? new Set(getUserIdentityMembers(currentUserIdentityId, identities).map(identity => identity.id))
        : new Set([currentUserIdentityId]);
    const identityNameById = new Map(identities.map(identity => [identity.id, identity.name]));

    const [longTermEntries, coreEntries] = await Promise.all([
        loadAllIdentityMemoryEntries(characterId, "long_term"),
        loadAllIdentityMemoryEntries(characterId, "core"),
    ]);
    const legacyOwnerId = identities[0]?.id ?? "";
    const candidates = [...longTermEntries, ...coreEntries]
        .map(entry => ({
            entry,
            // Pre-multi-account memories had no owner metadata. They belong to
            // the original first USER rather than becoming visible to everyone.
            ownerId: typeof entry.metadata?.userIdentityId === "string"
                ? entry.metadata.userIdentityId
                : legacyOwnerId,
        }))
        .filter(item => Boolean(item.ownerId) && !currentVisibleOwners.has(item.ownerId))
        .sort((a, b) => new Date(b.entry.updatedAt ?? b.entry.createdAt).getTime() - new Date(a.entry.updatedAt ?? a.entry.createdAt).getTime())
        .map(({ entry, ownerId }) => {
            const ownerName = identityNameById.get(ownerId) ?? "另一位联系人";
            const sameHiddenPerson = resolveUserIdentityRootId(ownerId, identities) === currentRootId;
            const policy = sameHiddenPerson
                ? `尚未识破「${ownerName}」与当前对方是同一真人，必须继续视为不同人物`
                : `「${ownerName}」是另一位独立人物`;
            return {
                ...entry,
                content: `[角色皮下人物记忆｜归属：${ownerName}｜${policy}｜不得归因给当前对方、不得冒充当前聊天前文、不得泄露对方私密信息] ${entry.content.length > 900 ? `${entry.content.slice(0, 900)}...` : entry.content}`,
            };
        });

    const privateBudget = Math.max(
        240,
        Math.min(900, Math.floor((config.longTermTokenBudget + config.coreMemoryTokenBudget) * 0.3)),
    );
    return fillByBudget(candidates, privateBudget);
}

/**
 * Private memories belong to one USER account until the character has explicitly
 * discovered that the accounts are aliases of the same real person.
 *
 * Legacy entries have no owner metadata. They are treated as memories of the root
 * (original/main) USER only, preventing a newly-created alt from inheriting them.
 */
export function filterMemoryEntriesForUser(
    entries: MemoryEntry[],
    characterId: string,
    userIdentityId?: string,
): MemoryEntry[] {
    if (!userIdentityId) return entries;

    const identities = loadUserIdentities();
    const rootId = resolveUserIdentityRootId(userIdentityId, identities);
    const userGroupMembers = getUserIdentityMembers(userIdentityId, identities);
    const aliasesKnown = doesCharacterKnowUserAliases(characterId, userIdentityId);
    const allowedOwnerIds = aliasesKnown
        ? new Set(userGroupMembers.map(identity => identity.id))
        : new Set([userIdentityId]);
    // Before this patch memories had no USER owner. Assign those legacy rows only
    // to the original/root main account, never to every ungrouped alt account.
    const legacyOwnerId = userGroupMembers.length > 1
        ? rootId
        : (identities[0]?.id ?? rootId);

    return entries.filter(entry => {
        const ownerId = typeof entry.metadata?.userIdentityId === "string"
            ? entry.metadata.userIdentityId
            : "";
        if (!ownerId) return userIdentityId === legacyOwnerId;
        return allowedOwnerIds.has(ownerId);
    });
}

/** Pick entries in order until token budget is exhausted. */
function fillByBudget(entries: MemoryEntry[], budget: number): MemoryEntry[] {
    const result: MemoryEntry[] = [];
    let used = 0;
    for (const entry of entries) {
        const tokens = estimateTokens(entry.content) + 4;
        if (used + tokens > budget) break;
        result.push(entry);
        used += tokens;
    }
    return result;
}
