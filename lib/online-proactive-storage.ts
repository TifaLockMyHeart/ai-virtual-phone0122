// “上线后没找TA”：只在 Float 前台累计停留时间。
// 刷新、闪退、划掉 PWA 后 30 分钟内回来会恢复同一轮；超过 30 分钟
// 才开启新轮次。所有状态按 USER账号 + CHAR账号 + 会话隔离。

import { kvGet, kvSet, registerKvMigration } from "./kv-db";

export const ONLINE_PROACTIVE_RULES_KEY = "ai_phone_online_proactive_rules_v1";
export const ONLINE_PRESENCE_STATE_KEY = "ai_phone_online_presence_state_v1";
registerKvMigration(ONLINE_PROACTIVE_RULES_KEY);
registerKvMigration(ONLINE_PRESENCE_STATE_KEY);

export const ONLINE_PROACTIVE_MAX_ATTEMPTS = 3;
export const ONLINE_PRESENCE_NEW_CYCLE_GAP_MS = 30 * 60_000;
const HEARTBEAT_DELTA_CAP_MS = 10_000;

export type OnlineProactiveRule = {
    id: string;
    characterId: string;
    sessionId: string;
    userIdentityId: string;
    intervalMinutes: number;
    createdAt: number;
    cycleId?: string;
    attemptCount?: number;
    baselineActiveMs?: number;
    lastAttemptActiveMs?: number;
    completedCycleId?: string;
};

export type OnlinePresenceState = {
    userIdentityId: string;
    cycleId: string;
    startedAt: number;
    lastSeenAt: number;
    activeElapsedMs: number;
    lastHeartbeatAt?: number;
};

function isRule(value: unknown): value is OnlineProactiveRule {
    if (!value || typeof value !== "object") return false;
    const item = value as Partial<OnlineProactiveRule>;
    return typeof item.id === "string"
        && typeof item.characterId === "string"
        && typeof item.sessionId === "string"
        && typeof item.userIdentityId === "string"
        && typeof item.intervalMinutes === "number"
        && typeof item.createdAt === "number";
}

function loadAllPresence(): Record<string, OnlinePresenceState> {
    if (typeof window === "undefined") return {};
    try {
        const parsed = JSON.parse(kvGet(ONLINE_PRESENCE_STATE_KEY) || "{}");
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? parsed as Record<string, OnlinePresenceState>
            : {};
    } catch {
        return {};
    }
}

function saveAllPresence(states: Record<string, OnlinePresenceState>): void {
    if (typeof window === "undefined") return;
    kvSet(ONLINE_PRESENCE_STATE_KEY, JSON.stringify(states));
}

export function loadOnlineProactiveRules(): OnlineProactiveRule[] {
    if (typeof window === "undefined") return [];
    try {
        const parsed = JSON.parse(kvGet(ONLINE_PROACTIVE_RULES_KEY) || "[]");
        return Array.isArray(parsed) ? parsed.filter(isRule) : [];
    } catch {
        return [];
    }
}

function saveRules(rules: OnlineProactiveRule[]): void {
    if (typeof window === "undefined") return;
    kvSet(ONLINE_PROACTIVE_RULES_KEY, JSON.stringify(rules.slice(0, 200)));
}

export function upsertOnlineProactiveRule(rule: OnlineProactiveRule): void {
    const rest = loadOnlineProactiveRules().filter(item => !(
        item.characterId === rule.characterId && item.userIdentityId === rule.userIdentityId
    ));
    saveRules([...rest, rule]);
}

export function removeOnlineProactiveRule(id: string): void {
    saveRules(loadOnlineProactiveRules().filter(item => item.id !== id));
}

function createPresence(userIdentityId: string, now: number): OnlinePresenceState {
    return {
        userIdentityId,
        cycleId: `online_${userIdentityId}_${now.toString(36)}`,
        startedAt: now,
        lastSeenAt: now,
        activeElapsedMs: 0,
        lastHeartbeatAt: now,
    };
}

/** Advance foreground time and return the current visit cycle. */
export function touchOnlinePresence(userIdentityId: string, now = Date.now()): OnlinePresenceState {
    const all = loadAllPresence();
    const current = all[userIdentityId];
    let next: OnlinePresenceState;
    if (!current || now - current.lastSeenAt > ONLINE_PRESENCE_NEW_CYCLE_GAP_MS) {
        next = createPresence(userIdentityId, now);
    } else {
        const delta = current.lastHeartbeatAt
            ? Math.max(0, Math.min(HEARTBEAT_DELTA_CAP_MS, now - current.lastHeartbeatAt))
            : 0;
        next = {
            ...current,
            lastSeenAt: now,
            activeElapsedMs: current.activeElapsedMs + delta,
            lastHeartbeatAt: now,
        };
    }
    all[userIdentityId] = next;
    saveAllPresence(all);
    return next;
}

/** Stop foreground accumulation without discarding the resumable visit. */
export function pauseOnlinePresence(userIdentityId: string, now = Date.now()): void {
    const all = loadAllPresence();
    const current = all[userIdentityId];
    if (!current) return;
    all[userIdentityId] = { ...current, lastSeenAt: now, lastHeartbeatAt: undefined };
    saveAllPresence(all);
}

export function syncOnlineRuleToCycle(ruleId: string, presence: OnlinePresenceState): OnlineProactiveRule | null {
    const rules = loadOnlineProactiveRules();
    const rule = rules.find(item => item.id === ruleId);
    if (!rule) return null;
    if (rule.cycleId !== presence.cycleId) {
        rule.cycleId = presence.cycleId;
        rule.attemptCount = 0;
        rule.baselineActiveMs = presence.activeElapsedMs;
        rule.lastAttemptActiveMs = undefined;
        rule.completedCycleId = undefined;
        saveRules(rules);
    } else if (rule.baselineActiveMs === undefined) {
        rule.baselineActiveMs = presence.activeElapsedMs;
        saveRules(rules);
    }
    return rule;
}

export function markOnlineProactiveAttempt(ruleId: string, presence: OnlinePresenceState): OnlineProactiveRule | null {
    const rules = loadOnlineProactiveRules();
    const rule = rules.find(item => item.id === ruleId);
    if (!rule) return null;
    rule.cycleId = presence.cycleId;
    rule.attemptCount = Math.min(ONLINE_PROACTIVE_MAX_ATTEMPTS, (rule.attemptCount || 0) + 1);
    rule.lastAttemptActiveMs = presence.activeElapsedMs;
    saveRules(rules);
    return rule;
}

/** Sending a real USER message to this session ends only that account's current visit campaign. */
export function completeOnlineProactiveForSession(sessionId: string, userIdentityId?: string): void {
    const rules = loadOnlineProactiveRules();
    let changed = false;
    const all = loadAllPresence();
    for (const rule of rules) {
        if (rule.sessionId !== sessionId || (userIdentityId && rule.userIdentityId !== userIdentityId)) continue;
        const presence = all[rule.userIdentityId];
        if (!presence) continue;
        rule.completedCycleId = presence.cycleId;
        changed = true;
    }
    if (changed) saveRules(rules);
}

export function isOnlineCampaignPendingForSession(sessionId: string, userIdentityId: string): boolean {
    const presence = loadAllPresence()[userIdentityId];
    if (!presence) return false;
    return loadOnlineProactiveRules().some(rule =>
        rule.sessionId === sessionId
        && rule.userIdentityId === userIdentityId
        && rule.cycleId === presence.cycleId
        && rule.completedCycleId !== presence.cycleId
        && (rule.attemptCount || 0) < ONLINE_PROACTIVE_MAX_ATTEMPTS
    );
}
