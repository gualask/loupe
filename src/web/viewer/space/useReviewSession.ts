import { useEffect, useMemo } from 'preact/hooks';
import type { SharedMockup } from '../../../shared/api/projects.ts';
import { createReviewSession, type ReviewSession } from '../session/session.ts';

/**
 * The session of a review space: created once per link, connected while the space is shown;
 * `onUnavailable` runs when the link stops giving access.
 */
export function useReviewSession(
    token: string,
    initial: SharedMockup,
    viewerKey: string | null,
    onUnavailable: () => void,
) {
    // biome-ignore lint/correctness/useExhaustiveDependencies: initial values only
    const session = useMemo(() => createReviewSession(token, initial, viewerKey), [token]);
    useEffect(() => {
        session.connect();
        return session.disconnect;
    }, [session]);
    useEffect(() => watchReview(session), [session]);
    const unavailable = session.unavailable.value;
    useEffect(() => {
        if (unavailable) onUnavailable();
    }, [unavailable, onUnavailable]);
    return session;
}

function watchReview(session: ReviewSession) {
    const check = () => void session.refreshShared();
    const stop = session.identity.watch(check);
    // Returning to a tab can fire visibilitychange and focus together, or either alone.
    let timer: number | undefined;
    function onReturn() {
        if (document.visibilityState === 'hidden') return;
        clearTimeout(timer);
        timer = window.setTimeout(check, 0);
    }
    addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
        stop();
        clearTimeout(timer);
        removeEventListener('focus', onReturn);
        document.removeEventListener('visibilitychange', onReturn);
    };
}
