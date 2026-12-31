import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { offerAtNextLoad } from '../drafts/drafts.ts';
import {
    discardPinDraft,
    hasPinDraft,
    type PinDraft,
    readPinDrafts,
    savePinDraft,
} from '../drafts/pin-drafts.ts';
import { recoverSubmissions, type Submission } from '../drafts/submissions.ts';
import type { ReviewSession } from '../session/session.ts';

type Offer = (pins: PinDraft[], general: boolean) => void;

/** Recover against the loaded version, even if the previous page never saw it change (§5.3). */
export function useDraftRecovery(session: ReviewSession, onOffer: Offer) {
    const { mockupId, version } = session.shared.value;
    const canWrite = session.canWrite.value;
    const offer = useRef(onOffer);
    offer.current = onOffer;
    usePreviousDrafts(session, offer);
    const outdated = session.outdated.value;
    useEffect(() => {
        if (outdated) offerAtNextLoad(mockupId);
    }, [outdated, mockupId]);

    // A reply may be interrupted before the first registration completes. A guest
    // can still recover that text in the original reply box.
    const canRecover = session.mayWrite.value && session.threadLoad.value === 'ready';
    useEffect(() => {
        if (!canRecover) return;
        return recoverSubmissions(mockupId, version, session.loadThreads, (value) => {
            if (!canWrite && value.target.kind !== 'reply') return false;
            return restoreSubmission(session, value, offer.current);
        });
    }, [canRecover, canWrite, mockupId, version, session]);
}

// Move text from an earlier version before the general box can open, even on a slow load.
function usePreviousDrafts(session: ReviewSession, offer: { current: Offer }) {
    const { mockupId, version } = session.shared.value;
    const canWrite = session.canWrite.value;
    const ready = session.loaded.value && canWrite;
    const previous = useRef<PinDraft[] | null | undefined>(undefined);
    useLayoutEffect(() => {
        if (!canWrite || previous.current !== undefined) return;
        previous.current = readPinDrafts(mockupId, version, session.drafts.setAside);
    }, [canWrite, mockupId, version, session]);

    useEffect(() => {
        if (!ready || !previous.current) return;
        const listed = new Set(session.threads.value.map((t) => t.id));
        const pins = collectUnsavedPins(mockupId, previous.current, listed);
        previous.current = null;
        const general = session.drafts.gather(listed);
        if (pins.length || general) offer.current(pins, general);
    }, [ready, mockupId, session, offer]);
}

function collectUnsavedPins(mockupId: string, pins: PinDraft[], listed: Set<string>) {
    const unsaved: PinDraft[] = [];
    for (const pin of pins) {
        if (!hasPinDraft(mockupId, pin.target)) continue;
        if (listed.has(pin.target.id)) discardPinDraft(mockupId, pin.target);
        else unsaved.push(pin);
    }
    return unsaved;
}

function restoreSubmission(
    session: ReviewSession,
    { target, body, version }: Submission,
    offer: Offer,
) {
    const current = session.shared.value;
    if (target.kind === 'pin' && version === current.version) {
        const pin = { target, version, body };
        if (!savePinDraft(current.mockupId, pin)) return false;
        offer([pin], false);
        return true;
    }
    const destination =
        target.kind === 'reply' &&
        version === current.version &&
        session.threads.value.some((thread) => thread.id === target.threadId)
            ? target
            : ({ kind: 'general' } as const);
    if (!session.drafts.restore(destination, body)) return false;
    if (destination.kind === 'general') offer([], true);
    return true;
}
