import { useEffect, useLayoutEffect, useState } from 'preact/hooks';
import type { PinAnchor } from '../../../shared/anchor.ts';
import { discardPinDraft, newPin, type PinDraft } from '../drafts/pin-drafts.ts';
import type { NewThread } from '../NewComment.tsx';
import type { ReviewSession } from '../session/session.ts';
import { useDraftRecovery } from './useDraftRecovery.ts';

type Action =
    { kind: 'inspect' } | { kind: 'comment'; draft: NewThread } | { kind: 'thread'; id: string };
export type ReviewActions = ReturnType<typeof useReviewActions>;

/** Only one tool can occupy the review space. Every exit makes room for pending drafts. */
export function useReviewActions(session: ReviewSession, reveal: () => void) {
    const [active, setActive] = useState<Action | null>(null);
    const inspecting = active?.kind === 'inspect';
    const composing = active?.kind === 'comment' ? active.draft : null;
    const openThread =
        active?.kind === 'thread'
            ? session.threads.value.find((t) => t.id === active.id)
            : undefined;
    const mayWrite = session.mayWrite.value;
    useEffect(() => {
        if ((inspecting && !mayWrite) || (active?.kind === 'thread' && !openThread))
            setActive(null);
    }, [active, inspecting, mayWrite, openThread]);

    const draft = usePendingDraft(session, composing);
    useLayoutEffect(() => {
        if (!draft || active || !mayWrite) return;
        reveal();
        setActive({ kind: 'comment', draft });
    }, [active, draft, mayWrite, reveal]);

    function start(tool: NewThread['target']['kind']) {
        void session.identity.join().then((joined) => {
            if (!joined) return;
            reveal();
            if (tool === 'pin')
                setActive((current) => (current?.kind === 'inspect' ? null : { kind: 'inspect' }));
            else setActive({ kind: 'comment', draft: { target: { kind: 'general' } } });
        });
    }

    return {
        inspecting,
        composing,
        openThread,
        startPin: () => start('pin'),
        startComment: () => start('general'),
        pick: (anchor: PinAnchor) =>
            setActive({ kind: 'comment', draft: { target: newPin(anchor) } }),
        select: (id: string) => setActive({ kind: 'thread', id }),
        close: () => setActive(null),
        cancel() {
            if (composing?.target.kind === 'pin')
                discardPinDraft(session.shared.value.mockupId, composing.target);
            setActive(null);
        },
        reopen(draft: NewThread) {
            setActive((current) => current ?? { kind: 'comment', draft });
        },
    };
}

/** Manually opening a box consumes its offer too. Other drafts keep their order. */
function usePendingDraft(session: ReviewSession, composing: NewThread | null) {
    const [queue, setQueue] = useState<NewThread[]>([]);
    const open = composing && composerKey(composing);
    useDraftRecovery(session, (pins, general) => {
        setQueue((pending) => pendingDrafts(pending, pins, general && open !== 'general'));
    });
    useLayoutEffect(() => {
        if (!open) return;
        const remaining = queue.filter((item) => composerKey(item) !== open);
        if (remaining.length !== queue.length) setQueue(remaining);
    }, [open, queue]);
    return queue[0];
}

// Interrupted general comments all share one box, while each pin has its own anchor.
function pendingDrafts(pending: NewThread[], pins: PinDraft[], general: boolean) {
    const next = [...pending];
    for (const { target, body } of pins) {
        next.push({ target, body, notice: 'You had not sent this pin yet.' });
    }
    if (general && !next.some((item) => composerKey(item) === 'general')) {
        next.push({
            target: { kind: 'general' },
            notice: 'Comments you had not sent yet. Send, edit or discard them.',
        });
    }
    return next;
}

// Consuming a pending offer and mounting its composer use the same box identity.
export function composerKey({ target }: NewThread) {
    return target.kind === 'pin' ? target.id : 'general';
}
