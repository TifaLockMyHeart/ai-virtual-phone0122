import { loadUserIdentities } from "./settings-storage";
import { resolveLegacyUserIdentityId } from "./user-identity-group";

export type MomentUserIdentityRef = {
    userIdentityId?: string;
};

/** Resolve the stable owner of Moments rows created before native USER accounts.
 *
 * New USER identities are prepended to the settings list, so identities[0] is
 * the newest account rather than the original one. Prefer a linked account
 * group's root; otherwise the oldest identity is the final list item.
 */
export function resolveLegacyMomentUserIdentityId(): string | undefined {
    return resolveLegacyUserIdentityId();
}

/** Older Moments rows only stored authorId="user". */
export function resolveMomentUserIdentityId(ref?: MomentUserIdentityRef | null): string | undefined {
    if (ref?.userIdentityId) return ref.userIdentityId;
    return resolveLegacyMomentUserIdentityId();
}

export function resolveMomentUserIdentity(ref?: MomentUserIdentityRef | null) {
    const identities = loadUserIdentities();
    const identityId = ref?.userIdentityId || resolveLegacyMomentUserIdentityId();
    return identities.find(identity => identity.id === identityId) ?? null;
}

export function isMomentOwnedByUserIdentity(
    ref: MomentUserIdentityRef | null | undefined,
    identityId: string | undefined,
): boolean {
    if (!identityId) return !resolveMomentUserIdentityId(ref);
    return resolveMomentUserIdentityId(ref) === identityId;
}
