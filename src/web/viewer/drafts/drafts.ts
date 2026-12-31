import { storage } from '../../lib/storage.ts';
import { discardPinDraft, savePinDraft } from './pin-drafts.ts';
import { type Submission, trackSubmission } from './submissions.ts';

// Older pages stored plain text with no comment id to verify.
const SENDING = 'sending:';
const draftOfSending = (name: string) => name.slice(SENDING.length, name.lastIndexOf(':'));
// Set when the next load should offer the general comment box's text, e.g. after a new version.
const offerName = (mockupId: string) => `draft-offer:${mockupId}`;

/** Appends `text` to the text of a box, as a paragraph of its own. */
export const joinText = (kept: string, text: string) =>
    kept.trim() ? `${kept.trim()}\n\n${text}` : text;

const readDraft = (key: string) => storage.get(key) ?? '';

/** Only an open box in this review should hear about text recovered by this session. */
export function createDraftBoxes(mockupId: string) {
    const prefix = `draft:${mockupId}:`;
    const general = `${prefix}general`;
    const reply = (threadId: string) => prefix + threadId;
    const draftKey = (target: Submission['target']) =>
        target.kind === 'reply' ? reply(target.threadId) : general;
    const listeners = new Set<(key: string, text: string) => void>();

    function box(key: string) {
        return {
            read: () => readDraft(key),
            save(text: string) {
                if (text.trim()) storage.set(key, text);
                else storage.remove(key);
            },
            onAppend(append: (text: string) => void) {
                const notify = (changed: string, added: string) => {
                    if (changed === key) append(added);
                };
                listeners.add(notify);
                return () => {
                    listeners.delete(notify);
                };
            },
        };
    }

    function notifyBox(key: string, text: string) {
        for (const notify of listeners) notify(key, text);
    }

    // Every recovery must also reach the open composer before its next keystroke.
    function appendTo(key: string, text: string) {
        if (!storage.set(key, joinText(readDraft(key), text))) return false;
        notifyBox(key, text);
        return true;
    }

    // A failed read or write must leave the only copy intact for the next recovery.
    function moveDraft(source: string, destination: string) {
        const text = storage.get(source)?.trim();
        if (text === undefined) return false;
        if (text && !appendTo(destination, text)) return false;
        storage.remove(source);
        return !!text;
    }

    function restoreRejected({ target, version, body }: Submission, stored: boolean) {
        if (target.kind === 'pin') {
            if (!stored) return false;
            return savePinDraft(mockupId, { version, target, body });
        }
        const key = draftKey(target);
        if (stored) {
            const restored = appendTo(key, body);
            if (restored) return true;
        }
        // Even with storage blocked, keep rejected text in the open box.
        notifyBox(key, body);
        return false;
    }

    /** Move the submitted text out of its box until the server confirms or rejects it. */
    function send(version: number, target: Submission['target'], body: string) {
        const submission = { version, target, body };
        const pending = trackSubmission(mockupId, submission);
        const key = draftKey(target);
        function clearSubmitted() {
            if (target.kind === 'pin') discardPinDraft(mockupId, target);
            else if (readDraft(key).trim() === body) storage.remove(key);
        }
        // If storage is full, keep the original until the server confirms the submission.
        if (pending.stored) clearSubmitted();
        return {
            id: pending.id,
            /** Let recovery check the original comment id before offering the text again. */
            defer() {
                pending.finish(false);
            },
            settle(saved: boolean) {
                let remove = saved;
                if (!saved) remove = restoreRejected(submission, pending.stored);
                else if (!pending.stored) clearSubmitted();
                pending.finish(remove);
            },
        };
    }

    return {
        general: box(general),
        reply: (threadId: string) => box(reply(threadId)),
        send,
        restore: (target: Submission['target'], body: string) => appendTo(draftKey(target), body),
        setAside(text: string) {
            if (!appendTo(general, text)) return false;
            offerAtNextLoad(mockupId);
            return true;
        },
        /** Once the list loads, offer replies to missing threads in the general box. */
        gather(listed: ReadonlySet<string>) {
            let offer = !!storage.get(offerName(mockupId));
            storage.remove(offerName(mockupId));
            for (const name of storage.names(SENDING + prefix)) {
                moveDraft(name, draftOfSending(name));
            }
            for (const name of storage.names(prefix)) {
                if (name === general || listed.has(name.slice(prefix.length))) continue;
                if (moveDraft(name, general)) offer = true;
            }
            return offer && !!readDraft(general).trim();
        },
    };
}

export type DraftBoxes = ReturnType<typeof createDraftBoxes>;
export type DraftBox = DraftBoxes['general'];

/** Asks the next load to offer the text of the general comment box. */
export function offerAtNextLoad(mockupId: string) {
    storage.set(offerName(mockupId), 'yes');
}
