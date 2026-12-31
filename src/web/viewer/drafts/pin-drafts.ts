import { z } from 'zod';
import type { PinAnchor } from '../../../shared/anchor.ts';
import { pinTargetSchema } from '../../../shared/api/reviews.ts';
import { versionNumberSchema } from '../../../shared/api/versions.ts';
import { storage } from '../../lib/storage.ts';
import { randomUUID } from '../../lib/uuid.ts';

const pinDraft = z.object({
    target: pinTargetSchema,
    version: versionNumberSchema,
    body: z.string(),
});
type PinTarget = z.infer<typeof pinTargetSchema>;
export type PinDraft = z.infer<typeof pinDraft>;

const prefix = (mockupId: string) => `pin-draft:${mockupId}:`;

const pinKey = (mockupId: string, target: PinTarget) => prefix(mockupId) + target.id;

/** Reserve the thread id when placing the pin so a reload can recognize a saved thread. */
export function newPin(anchor: PinAnchor): PinTarget {
    return { kind: 'pin', id: randomUUID(), anchor };
}

export function discardPinDraft(mockupId: string, target: PinTarget) {
    storage.remove(pinKey(mockupId, target));
}

/** Keep each unsent pin at its own position, even while another pin is written. */
export function savePinDraft(mockupId: string, draft: PinDraft) {
    if (draft.body.trim())
        return storage.set(pinKey(mockupId, draft.target), JSON.stringify(draft));
    discardPinDraft(mockupId, draft.target);
    return true;
}

export function hasPinDraft(mockupId: string, target: PinTarget) {
    return storage.get(pinKey(mockupId, target)) !== null;
}

/** Collect this version's pins and move older text out of anchors that no longer apply. */
export function readPinDrafts(
    mockupId: string,
    version: number,
    moveToGeneral: (body: string) => boolean,
) {
    const pins: PinDraft[] = [];
    for (const name of storage.names(prefix(mockupId))) {
        let draft: PinDraft;
        try {
            draft = pinDraft.parse(JSON.parse(storage.get(name) ?? 'null'));
        } catch {
            // A damaged entry must not prevent recovery of the other drafts.
            storage.remove(name);
            continue;
        }
        if (name !== pinKey(mockupId, draft.target) || !draft.body.trim()) {
            storage.remove(name);
            continue;
        }
        if (draft.version === version) {
            pins.push(draft);
        } else if (draft.version < version && moveToGeneral(draft.body)) {
            storage.remove(name);
        }
    }
    return pins;
}
