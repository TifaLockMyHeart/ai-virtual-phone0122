import { loadUserIdentities } from "./settings-storage";

export type MomentUserIdentityRef = {
    userIdentityId?: string;
};

/**
 * Older Moments rows only stored authorId="user". Those rows predate native
 * USER accounts, so they belong to the first (original/main) USER identity.
 */
export function resolveMomentUserIdentityId(ref?: MomentUserIdentityRef | null): string | undefined {
    if (ref?.userIdentityId) return ref.userIdentityId;
    return loadUserIdentities()[0]?.id;
}

export function resolveMomentUserIdentity(ref?: MomentUserIdentityRef | null) {
    const identities = loadUserIdentities();
    const identityId = ref?.userIdentityId || identities[0]?.id;
    return identities.find(identity => identity.id === identityId) ?? identities[0] ?? null;
}

export function isMomentOwnedByUserIdentity(
    ref: MomentUserIdentityRef | null | undefined,
    identityId: string | undefined,
): boolean {
    if (!identityId) return !resolveMomentUserIdentityId(ref);
    return resolveMomentUserIdentityId(ref) === identityId;
}
