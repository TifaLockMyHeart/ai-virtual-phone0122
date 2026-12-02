// 冷场重连：一轮真实对话结束后，用户超过 X 时间没有继续回复时，
// 角色可以重新开话题。规则按 USER账号 + CHAR账号 隔离；主动消息本身
// 不会成为下一轮冷场锚点。

import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import { loadChatSessions, resolveChatUserIdentityId } from "./chat-storage";

export const IDLE_RECONNECT_RULES_KEY = "ai_phone_idle_reconnect_rules_v1";
registerKvMigration(IDLE_RECONNECT_RULES_KEY);

/** 连发上限：用户不回复时最多主动发这么多次，回复后清零 */
export const IDLE_RECONNECT_MAX_CONSECUTIVE = 3;

export type IdleReconnectRule = {
    id: string;
    characterId: string;
    sessionId: string;
    /** USER account that owns this rule. */
    userIdentityId: string;
    /** 沉默阈值（分钟），1 分钟 ~ 72 小时 */
    intervalMinutes: number;
    /** 用户附加意图（可空） */
    intent: string;
    /** 自上次用户消息以来已连发次数 */
    consecutiveCount: number;
    /** 上次触发时刻（毫秒） */
    lastFiredAt?: number;
    /** 当前这次主动生成被用户停止后，短时间内不再重试 */
    suppressedUntil?: number;
    /** A proactive message was sent; cold reconnect waits for a real user reply. */
    waitingForUserAfterProactive?: boolean;
    createdAt: number;
};

function isRule(value: unknown): value is IdleReconnectRule {
    if (!value || typeof value !== "object") return false;
    const item = value as Partial<IdleReconnectRule>;
    return typeof item.id === "string"
        && typeof item.characterId === "string"
        && typeof item.sessionId === "string"
        && typeof item.intervalMinutes === "number"
        && typeof item.intent === "string"
        && typeof item.consecutiveCount === "number"
        && typeof item.createdAt === "number";
}

export function loadIdleReconnectRules(): IdleReconnectRule[] {
    if (typeof window === "undefined") return [];
    try {
        const raw = kvGet(IDLE_RECONNECT_RULES_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        if (!Array.isArray(parsed)) return [];
        const sessions = new Map(loadChatSessions().map(session => [session.id, session]));
        return parsed.filter(isRule).map(rule => ({
            ...rule,
            userIdentityId: typeof rule.userIdentityId === "string" && rule.userIdentityId
                ? rule.userIdentityId
                : sessions.get(rule.sessionId)?.userIdentityId || resolveChatUserIdentityId(rule.characterId),
        }));
    } catch {
        return [];
    }
}

function saveRules(rules: IdleReconnectRule[]): void {
    if (typeof window === "undefined") return;
    kvSet(IDLE_RECONNECT_RULES_KEY, JSON.stringify(rules.slice(0, 100)));
}

/** 每个 USER账号 + CHAR账号 一条：同组合再建即替换。 */
export function upsertIdleReconnectRule(rule: IdleReconnectRule): void {
    const rest = loadIdleReconnectRules().filter(item => !(
        item.characterId === rule.characterId && item.userIdentityId === rule.userIdentityId
    ));
    saveRules([...rest, rule]);
}

export function removeIdleReconnectRule(id: string): void {
    saveRules(loadIdleReconnectRules().filter(item => item.id !== id));
}

/** 记一次触发（本地触发或服务端触发回端合并时都调用）。 */
export function markIdleReconnectFired(id: string, firedAtMs: number): void {
    const rules = loadIdleReconnectRules();
    const rule = rules.find(item => item.id === id);
    if (!rule) return;
    if (!rule.lastFiredAt || firedAtMs > rule.lastFiredAt) {
        rule.lastFiredAt = firedAtMs;
        rule.consecutiveCount = Math.min(IDLE_RECONNECT_MAX_CONSECUTIVE, rule.consecutiveCount + 1);
        saveRules(rules);
    }
}

/** 用户停止了当前这次冷场生成：不计入连发，只推迟下一次尝试。 */
export function suppressIdleReconnectUntil(id: string, untilMs: number): IdleReconnectRule | null {
    const rules = loadIdleReconnectRules();
    const rule = rules.find(item => item.id === id);
    if (!rule) return null;
    rule.suppressedUntil = Math.max(rule.suppressedUntil ?? 0, untilMs);
    saveRules(rules);
    return rule;
}

/** 用户在该会话发了消息：连发计数清零。返回被重置的规则（用于重挂预约）。 */
export function resetIdleReconnectForSession(sessionId: string): IdleReconnectRule | null {
    const rules = loadIdleReconnectRules();
    const rule = rules.find(item => item.sessionId === sessionId);
    if (!rule) return null;
    if (rule.consecutiveCount !== 0) {
        rule.consecutiveCount = 0;
    }
    rule.suppressedUntil = undefined;
    rule.waitingForUserAfterProactive = false;
    saveRules(rules);
    return rule;
}

/** A proactive message must not recursively start/continue cold reconnect. */
export function waitForUserBeforeIdleReconnect(sessionId: string): void {
    const rules = loadIdleReconnectRules();
    const rule = rules.find(item => item.sessionId === sessionId);
    if (!rule) return;
    rule.waitingForUserAfterProactive = true;
    saveRules(rules);
}
