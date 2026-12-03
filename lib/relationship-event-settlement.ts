import { loadCharacters } from "./character-storage";
import { ChatEngineError } from "./chat-engine";
import { getLatestCharacterStateValues, type StateValue } from "./chat-storage";
import {
    getRelationshipEventSnapshot,
    upsertRelationshipEventSnapshot,
    type RelationshipEventSnapshot,
    type RelationshipEventSource,
} from "./relationship-event-storage";
import {
    loadApiConfigs,
    loadBindingConfig,
    resolveBinding,
    resolveUserIdentity,
} from "./settings-storage";
import { simpleLLMCallPreferStream } from "./simple-llm-stream";

const DEFAULT_STATE_VALUES: StateValue[] = [
    { name: "好感度", value: 50 },
    { name: "占有欲", value: 15 },
    { name: "焦虑值", value: 15 },
];

export type RelationshipEventSettlementInput = {
    source: RelationshipEventSource;
    sourceId: string;
    characterId: string;
    userIdentityId: string;
    userName?: string;
    transcript: string;
    occurredAt?: string;
    baselineValues?: StateValue[];
    appId: string;
    maxDelta: number;
    contextLabel: string;
    knowledgeBoundary?: string;
    force?: boolean;
};

type ProposedChange = {
    name?: unknown;
    before?: unknown;
    delta?: unknown;
};

function clampState(value: number): number {
    return Math.max(0, Math.min(100, Math.round(value)));
}

function clampDelta(value: number, limit: number): number {
    return Math.max(-limit, Math.min(limit, Math.round(value)));
}

function extractJsonObject(text: string): Record<string, unknown> | null {
    const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
        const parsed = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? parsed as Record<string, unknown>
            : null;
    } catch {
        return null;
    }
}

function normalizeBaseline(values: StateValue[]): StateValue[] {
    const seen = new Set<string>();
    const normalized: StateValue[] = [];
    for (const item of values) {
        const name = item.name?.trim();
        const value = Number(item.value);
        if (!name || !Number.isFinite(value) || seen.has(name)) continue;
        seen.add(name);
        normalized.push({ name, value: clampState(value) });
    }
    return normalized;
}

function resolveApiConfig(characterId: string, appId: string) {
    const slot = resolveBinding(loadBindingConfig(), characterId, appId);
    if (!slot.apiConfigId) throw new ChatEngineError("当前角色没有可用于关系结算的 API 绑定。");
    const config = loadApiConfigs().find(item => item.id === slot.apiConfigId);
    if (!config) throw new ChatEngineError("关系结算使用的 API 配置不存在。");
    return config;
}

/**
 * Settle one real-world/dream event into a relationship-state snapshot.
 * The hard cap is enforced in code; model output can never exceed it.
 */
export async function settleRelationshipEvent(
    input: RelationshipEventSettlementInput,
): Promise<RelationshipEventSnapshot> {
    const existing = getRelationshipEventSnapshot(input.source, input.sourceId);
    if (existing && !input.force) return existing;

    const character = loadCharacters().find(item => item.id === input.characterId);
    if (!character) throw new ChatEngineError("找不到需要结算关系的角色。");
    const userIdentity = resolveUserIdentity(input.characterId, input.appId);
    const latestCurrent = getLatestCharacterStateValues(input.characterId, {
        userIdentityId: input.userIdentityId,
    });
    const providedBaseline = normalizeBaseline(input.baselineValues || []);
    const currentBaseline = normalizeBaseline(latestCurrent);
    const hasStoredBaseline = providedBaseline.length > 0 || currentBaseline.length > 0;
    const baseline = providedBaseline.length > 0
        ? providedBaseline
        : currentBaseline.length > 0 ? currentBaseline : DEFAULT_STATE_VALUES;
    // A paused offline scene may coexist with later mainline changes. Evaluate the
    // scene against its start snapshot, but apply the bounded delta to today's
    // latest state so settlement never rolls newer relationship progress back.
    const applicationBaseline = currentBaseline.length > 0 ? currentBaseline : baseline;
    const previousDeltaByName = new Map((existing?.deltas || []).map(item => [item.name, item.value]));
    const applicationByName = new Map(applicationBaseline.map(item => [
        item.name,
        clampState(item.value - (input.force ? (previousDeltaByName.get(item.name) || 0) : 0)),
    ]));
    const baselineText = baseline.map(item => `${item.name}:${item.value}`).join("，");
    const currentText = applicationBaseline.map(item => `${item.name}:${item.value}`).join("，");
    const apiConfig = resolveApiConfig(input.characterId, input.appId);
    const maxDelta = Math.max(0, Math.floor(input.maxDelta));

    const prompt = [
        "你是关系状态结算器，只计算本场事件给角色带来的首次、有限的现实余波。",
        `事件类型：${input.contextLabel}`,
        `角色：${character.name}`,
        `用户身份：${input.userName || userIdentity?.name || "当前用户"}`,
        `本场开始时状态：${baselineText}`,
        currentText !== baselineText ? `当前主线最新状态：${currentText}（只把本场算出的有限增量加到这里，禁止回滚后来发生的进展）` : "",
        hasStoredBaseline
            ? "以上是已保存的真实状态，不得重新估算或重置。"
            : "尚无已保存状态；上面的数值只是安全起点。应结合既有关系谨慎判断，但本场事件本身仍只能造成小幅变化。",
        `硬上限：每个数值相对结算前最多变化 ±${maxDelta}；这是上限而不是目标。轻微、日常、无关紧要的情节应为 0 或 ±1，只有强烈且与关系直接相关的情节才可接近上限。`,
        "必须逐项评估所有给出的数值；人设、既有关系、事件强度和正负方向必须匹配，禁止为了戏剧性机械加满或减满。",
        input.knowledgeBoundary || "",
        `角色设定：${(character.persona || "").slice(0, 2400)}`,
        "",
        "本场完整记录：",
        input.transcript.slice(0, 16000),
        "",
        "只输出合法 JSON，不要 Markdown、解释或额外文字：",
        '{"changes":[{"name":"好感度","before":28,"delta":1},{"name":"占有欲","before":12,"delta":0},{"name":"焦虑值","before":10,"delta":-1}],"rationale":"一句简短依据"}',
        "name 必须沿用给出的字段；before 必须沿用结算前状态；delta 必须是整数。",
    ].filter(Boolean).join("\n");

    const response = await simpleLLMCallPreferStream(apiConfig, [{ role: "user", content: prompt }], {
        temperature: 0.2,
    });
    const parsed = extractJsonObject(response.content || "");
    if (!parsed) throw new ChatEngineError(response.error || "关系结算没有返回有效 JSON。");
    const proposed = Array.isArray(parsed.changes) ? parsed.changes as ProposedChange[] : [];
    const proposedByName = new Map<string, ProposedChange>();
    for (const item of proposed) {
        if (typeof item?.name !== "string") continue;
        proposedByName.set(item.name.trim(), item);
    }

    const stateValues: StateValue[] = [];
    const deltas: StateValue[] = [];
    for (const base of baseline) {
        const change = proposedByName.get(base.name);
        const proposedBefore = Number(change?.before);
        const before = !hasStoredBaseline && Number.isFinite(proposedBefore)
            ? clampState(proposedBefore)
            : base.value;
        const rawDelta = Number(change?.delta);
        const delta = Number.isFinite(rawDelta) ? clampDelta(rawDelta, maxDelta) : 0;
        const applyBefore = applicationByName.get(base.name) ?? before;
        stateValues.push({ name: base.name, value: clampState(applyBefore + delta) });
        deltas.push({ name: base.name, value: delta });
    }

    const settledAt = new Date().toISOString();
    const snapshot: RelationshipEventSnapshot = {
        id: existing?.id || `relationship_event_${input.source}_${input.sourceId}`,
        source: input.source,
        sourceId: input.sourceId,
        characterId: input.characterId,
        userIdentityId: input.userIdentityId,
        baselineValues: baseline,
        stateValues,
        deltas,
        occurredAt: input.occurredAt || settledAt,
        settledAt,
        rationale: typeof parsed.rationale === "string" ? parsed.rationale.slice(0, 500) : undefined,
    };
    upsertRelationshipEventSnapshot(snapshot);
    return snapshot;
}
