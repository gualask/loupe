import type { SharedMockup } from '../../../shared/api/projects.ts';
import { sameAuthor } from '../../../shared/api/reviews.ts';

type IdentitySnapshot = {
    key: string | null;
    stored: string | null;
    shared: SharedMockup;
};

export function viewerKeyForCheck({ key, stored, shared }: IdentitySnapshot) {
    return shared.me?.kind === 'editor' ? null : (stored ?? key);
}

/** Registration and link refresh must agree on which response still identifies this tab. */
export function checkIdentity(
    before: IdentitySnapshot,
    now: IdentitySnapshot,
    response: SharedMockup,
) {
    if (before.key !== now.key || before.stored !== now.stored) return { kind: 'stale' } as const;
    if (response.mockupId !== now.shared.mockupId) throw new Error('Review link changed mockup');

    const shown = now.shared.me;
    const verified = response.me;
    const key = viewerKeyForCheck(before);
    if (!shown && key && verified?.kind === 'viewer')
        return { kind: 'join', viewer: verified, key } as const;
    const unchanged = shown && verified ? sameAuthor(shown, verified) : shown === verified;
    return { kind: unchanged ? 'current' : 'changed' } as const;
}
