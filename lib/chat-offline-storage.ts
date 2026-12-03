import { loadChatSessions, type StateValue } from "./chat-storage";
import { formatChatTimestamp } from "./llm-prompt-assembler";
import { kvGet, kvRemove, kvSet, registerDynamicPrefix } from "./kv-db";
import { getRelationshipEventSnapshot, removeRelationshipEventSnapshot } from "./relationship-event-storage";

const CHAT_OFFLINE_TURNS_PREFIX = "ai_phone_chat_offline_turns:";
const CHAT_OFFLINE_SCENE_PREFIX = "ai_phone_chat_offline_scene:";
registerDynamicPrefix(CHAT_OFFLINE_TURNS_PREFIX);
registerDynamicPrefix(CHAT_OFFLINE_SCENE_PREFIX);

export type ChatOfflineScene = {
    id: string;
    sessionId: string;
    characterId: string;
    userIdentityId: string;
    startedAt: string;
    baselineValues: StateValue[];
};

export type ChatOfflineTurn = {
    id: string;
    sessionId: string;
    userContent: string;
    assistantContent: string;
    summary: string;
    summaryTag: string;
    rawText?: string;
    reasoningText?: string; // 模型思维链（reasoning/CoT）内容
    thinkingText?: string; // 预设格式 <thinking> 标签解析出的思维链（展示优先于 reasoningText）
    thinkingTag?: string; // 实际用于提取思维链的标签名（preset.thinking_tag 或默认 thinking）
    /** All turns with the same id form one resumable offline scene. */
    sceneId?: string;
    createdAt: string;
};

export type ChatOfflineProjectionEntry = {
    id: string;
    sessionId: string;
    groupSessionId?: string;
    timestamp: string;
    content: string;
};

export type ParsedOfflineResponse = {
    rawText: string;
    content: string;
    summary: string;
    summaryTag: string;
    thinking?: string; // 预设格式 <thinking> 标签内容（与模型 API 原生 reasoning 无关）
    thinkingTag?: string; // 实际用于提取思维链的标签名
};

function storageKey(sessionId: string): string {
    return `${CHAT_OFFLINE_TURNS_PREFIX}${sessionId}`;
}

function createTurnId(): string {
    return `offline_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function normalizeTurn(value: unknown): ChatOfflineTurn | null {
    if (!value || typeof value !== "object") return null;
    const item = value as Partial<ChatOfflineTurn>;
    if (typeof item.id !== "string" || typeof item.sessionId !== "string") return null;
    if (typeof item.userContent !== "string" || typeof item.assistantContent !== "string") return null;
    if (typeof item.createdAt !== "string") return null;
    return {
        id: item.id,
        sessionId: item.sessionId,
        userContent: item.userContent,
        assistantContent: item.assistantContent,
        summary: typeof item.summary === "string" ? item.summary : "",
        summaryTag: typeof item.summaryTag === "string" && item.summaryTag.trim() ? item.summaryTag.trim() : "summary",
        rawText: typeof item.rawText === "string" ? item.rawText : undefined,
        reasoningText: typeof item.reasoningText === "string" ? item.reasoningText : undefined,
        thinkingText: typeof item.thinkingText === "string" ? item.thinkingText : undefined,
        thinkingTag: typeof item.thinkingTag === "string" ? item.thinkingTag : undefined,
        sceneId: typeof item.sceneId === "string" ? item.sceneId : undefined,
        createdAt: item.createdAt,
    };
}

export function loadChatOfflineTurns(sessionId: string): ChatOfflineTurn[] {
    try {
        const raw = kvGet(storageKey(sessionId));
        const parsed = raw ? JSON.parse(raw) as unknown : [];
        if (!Array.isArray(parsed)) return [];
        return parsed
            .map(normalizeTurn)
            .filter((turn): turn is ChatOfflineTurn => Boolean(turn))
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    } catch {
        return [];
    }
}

export function saveChatOfflineTurns(sessionId: string, turns: ChatOfflineTurn[]): void {
    const normalized = turns
        .map(normalizeTurn)
        .filter((turn): turn is ChatOfflineTurn => Boolean(turn))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    kvSet(storageKey(sessionId), JSON.stringify(normalized));
}

export function clearChatOfflineTurns(sessionId: string): void {
    const sceneIds = new Set(loadChatOfflineTurns(sessionId).map(turn => turn.sceneId).filter(Boolean) as string[]);
    const active = getActiveChatOfflineScene(sessionId);
    if (active) sceneIds.add(active.id);
    for (const sceneId of sceneIds) removeRelationshipEventSnapshot("offline_scene", sceneId);
    kvRemove(storageKey(sessionId));
    kvRemove(sceneStorageKey(sessionId));
}

export function appendChatOfflineTurn(input: {
    sessionId: string;
    userContent: string;
    assistantContent: string;
    summary: string;
    summaryTag: string;
    rawText?: string;
    reasoningText?: string;
    thinkingText?: string;
    thinkingTag?: string;
    sceneId?: string;
}): ChatOfflineTurn {
    const turn: ChatOfflineTurn = {
        id: createTurnId(),
        sessionId: input.sessionId,
        userContent: input.userContent,
        assistantContent: input.assistantContent,
        summary: input.summary,
        summaryTag: input.summaryTag.trim() || "summary",
        rawText: input.rawText,
        reasoningText: input.reasoningText,
        thinkingText: input.thinkingText,
        thinkingTag: input.thinkingTag,
        sceneId: input.sceneId,
        createdAt: new Date().toISOString(),
    };
    saveChatOfflineTurns(input.sessionId, [...loadChatOfflineTurns(input.sessionId), turn]);
    return turn;
}

export function updateChatOfflineTurn(
    sessionId: string,
    turnId: string,
    patch: Partial<Pick<ChatOfflineTurn, "userContent" | "assistantContent" | "summary" | "summaryTag" | "rawText" | "reasoningText" | "thinkingText" | "thinkingTag" | "sceneId">>,
): ChatOfflineTurn | null {
    const existing = loadChatOfflineTurns(sessionId);
    const target = existing.find(turn => turn.id === turnId);
    if (!target) return null;
    const updated: ChatOfflineTurn = {
        ...target,
        ...patch,
        summaryTag: patch.summaryTag?.trim() || target.summaryTag || "summary",
    };
    const turns = existing.map(turn => turn.id === turnId ? updated : turn);
    saveChatOfflineTurns(sessionId, turns);
    if (updated.sceneId) reopenSettledChatOfflineScene(sessionId, updated.sceneId);
    return updated;
}

function sceneStorageKey(sessionId: string): string {
    return `${CHAT_OFFLINE_SCENE_PREFIX}${sessionId}`;
}

function normalizeStateValues(value: unknown): StateValue[] {
    if (!Array.isArray(value)) return [];
    return value.flatMap(raw => {
        if (!raw || typeof raw !== "object") return [];
        const item = raw as Partial<StateValue>;
        const name = typeof item.name === "string" ? item.name.trim() : "";
        const number = Number(item.value);
        return name && Number.isFinite(number)
            ? [{ name, value: Math.max(0, Math.min(100, Math.round(number))) }]
            : [];
    });
}

export function getActiveChatOfflineScene(sessionId: string): ChatOfflineScene | null {
    try {
        const raw = kvGet(sceneStorageKey(sessionId));
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<ChatOfflineScene>;
        if (typeof parsed.id !== "string" || typeof parsed.sessionId !== "string") return null;
        if (typeof parsed.characterId !== "string" || typeof parsed.userIdentityId !== "string") return null;
        if (typeof parsed.startedAt !== "string") return null;
        return {
            id: parsed.id,
            sessionId: parsed.sessionId,
            characterId: parsed.characterId,
            userIdentityId: parsed.userIdentityId,
            startedAt: parsed.startedAt,
            baselineValues: normalizeStateValues(parsed.baselineValues),
        };
    } catch {
        return null;
    }
}

export function ensureActiveChatOfflineScene(input: {
    sessionId: string;
    characterId: string;
    userIdentityId: string;
    baselineValues: StateValue[];
}): ChatOfflineScene {
    const current = getActiveChatOfflineScene(input.sessionId);
    if (current
        && current.characterId === input.characterId
        && current.userIdentityId === input.userIdentityId
    ) return current;
    const startedAt = new Date().toISOString();
    const scene: ChatOfflineScene = {
        id: `offline_scene_${input.sessionId}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        sessionId: input.sessionId,
        characterId: input.characterId,
        userIdentityId: input.userIdentityId,
        startedAt,
        baselineValues: normalizeStateValues(input.baselineValues),
    };
    kvSet(sceneStorageKey(input.sessionId), JSON.stringify(scene));
    return scene;
}

export function closeActiveChatOfflineScene(sessionId: string, expectedSceneId?: string): void {
    const current = getActiveChatOfflineScene(sessionId);
    if (!current || (expectedSceneId && current.id !== expectedSceneId)) return;
    kvRemove(sceneStorageKey(sessionId));
}

export function getChatOfflineSceneTurns(sessionId: string, sceneId: string): ChatOfflineTurn[] {
    return loadChatOfflineTurns(sessionId).filter(turn => turn.sceneId === sceneId);
}

/** Editing/retrying a settled scene reopens the same source id and baseline for recalculation. */
export function reopenSettledChatOfflineScene(sessionId: string, sceneId: string): ChatOfflineScene | null {
    const snapshot = getRelationshipEventSnapshot("offline_scene", sceneId);
    if (!snapshot) return getActiveChatOfflineScene(sessionId);
    const current = getActiveChatOfflineScene(sessionId);
    if (current && current.id !== sceneId) return current;
    const scene: ChatOfflineScene = {
        id: sceneId,
        sessionId,
        characterId: snapshot.characterId,
        userIdentityId: snapshot.userIdentityId,
        startedAt: snapshot.occurredAt,
        baselineValues: snapshot.baselineValues,
    };
    kvSet(sceneStorageKey(sessionId), JSON.stringify(scene));
    return scene;
}

export function deleteChatOfflineTurn(sessionId: string, turnId: string): ChatOfflineTurn[] {
    const turns = loadChatOfflineTurns(sessionId);
    const removed = turns.find(turn => turn.id === turnId);
    const next = turns.filter((turn) => turn.id !== turnId);
    saveChatOfflineTurns(sessionId, next);
    if (removed?.sceneId) {
        const activeBefore = getActiveChatOfflineScene(sessionId);
        if (next.some(turn => turn.sceneId === removed.sceneId)
            && (!activeBefore || activeBefore.id === removed.sceneId)
        ) reopenSettledChatOfflineScene(sessionId, removed.sceneId);
        else removeRelationshipEventSnapshot("offline_scene", removed.sceneId);
    }
    const active = getActiveChatOfflineScene(sessionId);
    if (active && !next.some(turn => turn.sceneId === active.id)) closeActiveChatOfflineScene(sessionId, active.id);
    return next;
}

export function deleteChatOfflineTurnsFrom(sessionId: string, turnId: string): ChatOfflineTurn[] {
    const turns = loadChatOfflineTurns(sessionId);
    const idx = turns.findIndex((turn) => turn.id === turnId);
    if (idx < 0) return turns;
    const removedSceneIds = new Set(turns.slice(idx).map(turn => turn.sceneId).filter(Boolean) as string[]);
    const next = turns.slice(0, idx);
    saveChatOfflineTurns(sessionId, next);
    const activeBefore = getActiveChatOfflineScene(sessionId);
    for (const sceneId of removedSceneIds) {
        if (next.some(turn => turn.sceneId === sceneId)
            && (!activeBefore || activeBefore.id === sceneId)
        ) reopenSettledChatOfflineScene(sessionId, sceneId);
        else removeRelationshipEventSnapshot("offline_scene", sceneId);
    }
    const active = getActiveChatOfflineScene(sessionId);
    if (active && !next.some(turn => turn.sceneId === active.id)) closeActiveChatOfflineScene(sessionId, active.id);
    return next;
}

function compactProjectionText(text: string, maxLen: number): string {
    const plain = text
        .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/[#>*_`-]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    if (!plain) return "";
    return plain.length > maxLen ? `${plain.slice(0, maxLen)}...` : plain;
}

export function loadChatOfflineProjectionEntries(
    characterId: string,
    options?: { afterTimestamp?: string; excludeSessionId?: string },
): ChatOfflineProjectionEntry[] {
    const sessions = loadChatSessions().filter((session) => {
        if (session.id === options?.excludeSessionId) return false;
        if (session.isGroup) return session.participantIds?.includes(characterId);
        return session.contactId === characterId;
    });

    const entries: ChatOfflineProjectionEntry[] = [];
    for (const session of sessions) {
        for (const turn of loadChatOfflineTurns(session.id)) {
            if (options?.afterTimestamp && turn.createdAt <= options.afterTimestamp) continue;
            const summaryText = compactProjectionText(turn.summary, 500);
            if (!summaryText) continue;
            const ts = formatChatTimestamp(turn.createdAt);
            entries.push({
                id: `chat_offline_projection_${turn.id}`,
                sessionId: session.id,
                ...(session.isGroup ? { groupSessionId: session.id } : {}),
                timestamp: turn.createdAt,
                content: `[事件 ${ts}] ${summaryText}`,
            });
        }
    }

    return entries.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

function escapeTagName(tag: string): string {
    return tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractXmlField(rawText: string, tags: string[]): string {
    const candidates = tags
        .map((tag) => tag.trim())
        .filter(Boolean)
        .filter((tag, index, list) => list.indexOf(tag) === index);
    for (const tag of candidates) {
        const escaped = escapeTagName(tag);
        const match = rawText.match(new RegExp(`<${escaped}>([\\s\\S]*?)</${escaped}>`, "i"));
        const content = match?.[1]?.trim();
        if (content) return content;
    }
    return "";
}

function stripXmlField(rawText: string, tag: string): string {
    if (!tag.trim()) return rawText;
    const escaped = escapeTagName(tag.trim());
    return rawText.replace(new RegExp(`<${escaped}>[\\s\\S]*?</${escaped}>`, "gi"), "").trim();
}

/** 从原始输出中提取指定标签包裹的思维链（仅当预设开启标签解析时调用）。
 *  默认标签 thinking 时兼容 thought / think（DeepSeek R1 系模型输出 <think>）。 */
export function extractThinkingTag(rawText: string, tag?: string): string {
    const effective = (tag || "thinking").trim() || "thinking";
    const tags = effective === "thinking" ? ["thinking", "thought", "think"] : [effective];
    return extractXmlField(rawText.trim(), tags).trim();
}

export function parseOfflineResponse(rawText: string, summaryTag: string): ParsedOfflineResponse {
    const trimmed = rawText.trim();
    const effectiveSummaryTag = summaryTag.trim() || "summary";
    const summary = extractXmlField(trimmed, [effectiveSummaryTag, "summary"]);
    let content = extractXmlField(trimmed, ["content"]);
    if (!content) {
        // 无 <content> 标签时回退到剥掉摘要标签后的全文
        content = stripXmlField(stripXmlField(trimmed, effectiveSummaryTag), "summary");
    }
    return {
        rawText: trimmed,
        content: content.trim(),
        summary: summary.trim(),
        summaryTag: effectiveSummaryTag,
    };
}

// ── 聊天列表用：最后一条线下记录 ─────────────────────────────
// 聊天列表在每次渲染时都会逐会话读取，这里按原始 JSON 串缓存解析结果，
// 避免把整段线下记录反复 parse。
const lastTurnCache = new Map<string, { raw: string; turn: ChatOfflineTurn | null }>();

export function getLastChatOfflineTurn(sessionId: string): ChatOfflineTurn | null {
    let raw = "";
    try {
        raw = kvGet(storageKey(sessionId)) || "";
    } catch {
        return null;
    }
    const cached = lastTurnCache.get(sessionId);
    if (cached && cached.raw === raw) return cached.turn;
    const turns = raw ? loadChatOfflineTurns(sessionId) : [];
    const turn = turns.length ? turns[turns.length - 1] : null;
    lastTurnCache.set(sessionId, { raw, turn });
    return turn;
}

// 线下记录没有普通消息那样的 preview 字段，这里从摘要/正文里压一条出来，
// 并带上「线下」标记，方便在列表里跟线上消息区分。
export function getChatOfflineTurnPreview(turn: ChatOfflineTurn | null): string {
    if (!turn) return "";
    const source = turn.summary.trim() || turn.assistantContent.trim() || turn.userContent.trim();
    const text = compactProjectionText(source, 60);
    return text ? `[线下] ${text}` : "";
}
