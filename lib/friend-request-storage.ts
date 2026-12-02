import { loadCharacters } from "./character-storage";
import { loadChatContacts, resolveChatUserIdentityId } from "./chat-storage";
import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import { resolveLegacyUserIdentityId } from "./user-identity-group";
// Friend requests are partitioned by USER identity + character account.

export type FriendRequest = {
    id: string;
    characterId: string;
    userIdentityId?: string;
    message: string;
    status: "pending" | "accepted" | "rejected" | "abandoned";
    round: number;
    createdAt: string;
};

const STORAGE_KEY = "ai_phone_friend_requests_v1";
registerKvMigration(STORAGE_KEY);

function saveFriendRequests(requests: FriendRequest[]): void {
    if (typeof window === "undefined") return;
    kvSet(STORAGE_KEY, JSON.stringify(requests));
}
function loadAllFriendRequests(): FriendRequest[] {
    if (typeof window === "undefined") return [];
    try {
        const parsed = JSON.parse(kvGet(STORAGE_KEY) || "[]");
        if (!Array.isArray(parsed)) return [];
        let changed = false;
        const requests = (parsed as FriendRequest[]).map(request => {
            if (request.userIdentityId) return request;
            changed = true;
            return {
                ...request,
                userIdentityId: resolveLegacyUserIdentityId() || resolveChatUserIdentityId(request.characterId),
            };
        });
        if (changed) saveFriendRequests(requests);
        return requests;
    } catch { return []; }
}
export function loadFriendRequests(): FriendRequest[] {
    return loadAllFriendRequests().filter(r => r.userIdentityId === resolveChatUserIdentityId(r.characterId));
}
export function addFriendRequest(characterId: string, message: string, round: number, userIdentityId = resolveChatUserIdentityId(characterId)): FriendRequest {
    const all = loadAllFriendRequests();
    const req: FriendRequest = {
        id: `freq_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        characterId, userIdentityId, message, status: "pending", round,
        createdAt: new Date().toISOString(),
    };
    saveFriendRequests([...all, req]);
    return req;
}
export function updateFriendRequestStatus(requestId: string, status: FriendRequest["status"]): void {
    const all = loadAllFriendRequests();
    const item = all.find(r => r.id === requestId);
    if (item) { item.status = status; saveFriendRequests(all); }
}
export function getPendingFriendRequests(): FriendRequest[] {
    const all = loadAllFriendRequests();
    const visible = all.filter(r => r.userIdentityId === resolveChatUserIdentityId(r.characterId));
    const validCharacters = new Set(loadCharacters().map(c => c.id));
    const contacts = new Set(loadChatContacts().map(c => c.characterId));
    const stale = new Set(visible.filter(r => r.status === "pending" && (!validCharacters.has(r.characterId) || contacts.has(r.characterId))).map(r => r.id));
    if (stale.size) saveFriendRequests(all.filter(r => !stale.has(r.id)));
    return visible.filter(r => r.status === "pending" && !stale.has(r.id));
}
export function getLatestRequestForCharacter(characterId: string, userIdentityId = resolveChatUserIdentityId(characterId)): FriendRequest | null {
    const list = loadAllFriendRequests().filter(r => r.characterId === characterId && r.userIdentityId === userIdentityId);
    return list.length ? list[list.length - 1] : null;
}
export function clearRequestsForCharacter(characterId: string, userIdentityId = resolveChatUserIdentityId(characterId)): void {
    saveFriendRequests(loadAllFriendRequests().filter(r => !(r.characterId === characterId && r.userIdentityId === userIdentityId)));
}
export function dispatchFriendRequestUpdated(): void {
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("friend-requests-updated"));
}
