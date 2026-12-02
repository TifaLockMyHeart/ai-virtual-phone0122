import { loadUserIdentities } from "./settings-storage";

export type UserIdentityAccount = {
    id: string;
    name: string;
    identityGroupId?: string;
};

/**
 * Resolve the stable owner for records created before native USER accounts.
 * New identities are prepended to the settings list, so the first item is the
 * newest account. Prefer a linked account group's stable root; otherwise use
 * the oldest identity (the final list item). This result never changes merely
 * because the user switches accounts.
 */
export function resolveLegacyUserIdentityId(
    identities: UserIdentityAccount[] = loadUserIdentities(),
): string | undefined {
    if (identities.length === 0) return undefined;

    const rootCounts = new Map<string, number>();
    for (const identity of identities) {
        const rootId = resolveUserIdentityRootId(identity.id, identities);
        rootCounts.set(rootId, (rootCounts.get(rootId) ?? 0) + 1);
    }
    const indexById = new Map(identities.map((identity, index) => [identity.id, index]));
    const linkedRoots = [...rootCounts.entries()]
        .filter(([, count]) => count > 1)
        .map(([rootId]) => rootId)
        .filter(rootId => indexById.has(rootId))
        .sort((a, b) => (indexById.get(b) ?? -1) - (indexById.get(a) ?? -1));
    if (linkedRoots[0]) return linkedRoots[0];

    const oldestIdentityId = identities[identities.length - 1]?.id;
    return oldestIdentityId
        ? resolveUserIdentityRootId(oldestIdentityId, identities)
        : undefined;
}

export function resolveUserIdentityRootId(
    identityId: string,
    identities: UserIdentityAccount[] = loadUserIdentities(),
): string {
    const byId = new Map(identities.map(identity => [identity.id, identity]));
    const visited = new Set<string>();
    let currentId = identityId;
    while (!visited.has(currentId)) {
        visited.add(currentId);
        const nextId = byId.get(currentId)?.identityGroupId?.trim();
        if (!nextId || nextId === currentId) return currentId;
        currentId = nextId;
    }
    return currentId;
}

export function getUserIdentityMembers(
    identityId: string,
    identities: UserIdentityAccount[] = loadUserIdentities(),
): UserIdentityAccount[] {
    const rootId = resolveUserIdentityRootId(identityId, identities);
    return identities
        .filter(identity => resolveUserIdentityRootId(identity.id, identities) === rootId)
        .sort((a, b) => {
            if (a.id === identityId) return -1;
            if (b.id === identityId) return 1;
            if (a.id === rootId) return -1;
            if (b.id === rootId) return 1;
            return a.name.localeCompare(b.name);
        });
}
