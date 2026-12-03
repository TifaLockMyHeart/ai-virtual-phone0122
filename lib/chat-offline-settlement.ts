import { ChatEngineError } from "./chat-engine";
import {
    closeActiveChatOfflineScene,
    getActiveChatOfflineScene,
    getChatOfflineSceneTurns,
    type ChatOfflineScene,
} from "./chat-offline-storage";
import { settleRelationshipEvent } from "./relationship-event-settlement";
import type { RelationshipEventSnapshot } from "./relationship-event-storage";

export type ChatOfflineSettlementResult = {
    scene: ChatOfflineScene;
    snapshot: RelationshipEventSnapshot;
};

function formatTranscript(sessionId: string, sceneId: string): string {
    return getChatOfflineSceneTurns(sessionId, sceneId)
        .map((turn, index) => [
            `第 ${index + 1} 轮`,
            `用户：${turn.userContent || "（无发言）"}`,
            `角色：${turn.assistantContent}`,
            turn.summary ? `事件摘要：${turn.summary}` : "",
        ].filter(Boolean).join("\n"))
        .join("\n\n");
}

/** Settle and close the active scene. Failures leave it active and resumable. */
export async function settleActiveChatOfflineScene(
    sessionId: string,
): Promise<ChatOfflineSettlementResult | null> {
    const scene = getActiveChatOfflineScene(sessionId);
    if (!scene) return null;
    const transcript = formatTranscript(sessionId, scene.id);
    if (!transcript.trim()) throw new ChatEngineError("本场线下剧情还没有可结算的内容。");

    const snapshot = await settleRelationshipEvent({
        source: "offline_scene",
        sourceId: scene.id,
        characterId: scene.characterId,
        userIdentityId: scene.userIdentityId,
        transcript,
        occurredAt: new Date().toISOString(),
        baselineValues: scene.baselineValues,
        appId: "chat",
        maxDelta: 4,
        contextLabel: "现实线下剧情",
        knowledgeBoundary: "这是现实中已经发生的同一场线下剧情。只结算本场新增影响，不要重复计算更早的聊天、记忆或其他场景。",
        force: true,
    });
    closeActiveChatOfflineScene(sessionId, scene.id);
    return { scene, snapshot };
}
