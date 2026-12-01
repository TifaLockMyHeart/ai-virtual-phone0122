import { loadUserIdentities } from "./settings-storage";

export type UserIdentityAccount = {
    id: string;
    name: string;
    identityGroupId?: string;
};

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
