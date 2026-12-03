import { getCharacterIdentityMembers } from "./character-identity";
import { kvGet, kvRemove, kvSet, registerKvMigration } from "./kv-db";

const RELATIONSHIP_EVENTS_KEY = "ai_phone_relationship_events_v1";
registerKvMigration(RELATIONSHIP_EVENTS_KEY);

export type RelationshipEventSource = "offline_scene" | "dream";

export type RelationshipEventStateValue = {
    name: string;
    value: number;
};

export type RelationshipEventSnapshot = {
    id: string;
    source: RelationshipEventSource;
    sourceId: string;
    characterId: string;
    userIdentityId: string;
    baselineValues: RelationshipEventStateValue[];
    stateValues: RelationshipEventStateValue[];
    deltas: RelationshipEventStateValue[];
    occurredAt: string;
    settledAt: string;
    rationale?: string;
};

function normalizeValues(value: unknown): RelationshipEventStateValue[] {
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const result: RelationshipEventStateValue[] = [];
    for (const raw of value) {
        if (!raw || typeof raw !== "object") continue;
        const item = raw as Partial<RelationshipEventStateValue>;
        const name = typeof item.name === "string" ? item.name.trim() : "";
        const number = Number(item.value);
        if (!name || !Number.isFinite(number) || seen.has(name)) continue;
        seen.add(name);
        result.push({ name, value: Math.max(0, Math.min(100, Math.round(number))) });
    }
    return result;
}

function normalizeDeltas(value: unknown): RelationshipEventStateValue[] {
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const result: RelationshipEventStateValue[] = [];
    for (const raw of value) {
        if (!raw || typeof raw !== "object") continue;
        const item = raw as Partial<RelationshipEventStateValue>;
        const name = typeof item.name === "string" ? item.name.trim() : "";
        const number = Number(item.value);
        if (!name || !Number.isFinite(number) || seen.has(name)) continue;
        seen.add(name);
        result.push({ name, value: Math.round(number) });
    }
    return result;
}

function normalizeSnapshot(value: unknown): RelationshipEventSnapshot | null {
    if (!value || typeof value !== "object") return null;
    const item = value as Partial<RelationshipEventSnapshot>;
    if (typeof item.id !== "string" || typeof item.sourceId !== "string") return null;
    if (item.source !== "offline_scene" && item.source !== "dream") return null;
    if (typeof item.characterId !== "string" || typeof item.userIdentityId !== "string") return null;
    if (typeof item.occurredAt !== "string" || typeof item.settledAt !== "string") return null;
    return {
        id: item.id,
        source: item.source,
        sourceId: item.sourceId,
        characterId: item.characterId,
        userIdentityId: item.userIdentityId,
        baselineValues: normalizeValues(item.baselineValues),
        stateValues: normalizeValues(item.stateValues),
        deltas: normalizeDeltas(item.deltas),
        occurredAt: item.occurredAt,
        settledAt: item.settledAt,
        rationale: typeof item.rationale === "string" ? item.rationale : undefined,
    };
}

export function loadRelationshipEventSnapshots(): RelationshipEventSnapshot[] {
    if (typeof window === "undefined") return [];
    try {
        const parsed = JSON.parse(kvGet(RELATIONSHIP_EVENTS_KEY) || "[]") as unknown;
        if (!Array.isArray(parsed)) return [];
        return parsed
            .map(normalizeSnapshot)
            .filter((item): item is RelationshipEventSnapshot => Boolean(item));
    } catch {
        return [];
    }
}

function saveSnapshots(items: RelationshipEventSnapshot[]): void {
    if (typeof window === "undefined") return;
    kvSet(RELATIONSHIP_EVENTS_KEY, JSON.stringify(items.slice(-1000)));
}

/** Upsert by source + sourceId so retries and re-settlement replace instead of stacking. */
export function upsertRelationshipEventSnapshot(snapshot: RelationshipEventSnapshot): void {
    const normalized = normalizeSnapshot(snapshot);
    if (!normalized) return;
    const rest = loadRelationshipEventSnapshots().filter(item => !(
        item.source === normalized.source && item.sourceId === normalized.sourceId
    ));
    saveSnapshots([...rest, normalized]);
}

export function removeRelationshipEventSnapshot(source: RelationshipEventSource, sourceId: string): void {
    const next = loadRelationshipEventSnapshots().filter(item => !(item.source === source && item.sourceId === sourceId));
    if (next.length === 0) kvRemove(RELATIONSHIP_EVENTS_KEY);
    else saveSnapshots(next);
}

export function getRelationshipEventSnapshot(
    source: RelationshipEventSource,
    sourceId: string,
): RelationshipEventSnapshot | undefined {
    return loadRelationshipEventSnapshots().find(item => item.source === source && item.sourceId === sourceId);
}

export function loadRelationshipEventSnapshotsForCharacter(
    characterId: string,
    userIdentityId?: string,
): RelationshipEventSnapshot[] {
    const memberIds = new Set(getCharacterIdentityMembers(characterId).map(member => member.id));
    return loadRelationshipEventSnapshots()
        .filter(item => memberIds.has(item.characterId))
        .filter(item => !userIdentityId || item.userIdentityId === userIdentityId)
        .sort((a, b) => {
            const timeDiff = Date.parse(a.occurredAt) - Date.parse(b.occurredAt);
            return timeDiff || a.id.localeCompare(b.id);
        });
}
