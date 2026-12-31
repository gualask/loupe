import { z } from 'zod';
import { type Thread, threadTargetSchema } from '../../../shared/api/reviews.ts';
import { versionNumberSchema } from '../../../shared/api/versions.ts';
import { INITIAL_RETRY_MS, nextRetryDelay } from '../../lib/retry.ts';
import { storage, storageKey } from '../../lib/storage.ts';
import { randomUUID } from '../../lib/uuid.ts';
import { LEASE_MS, leaseExpiry, renewLease, withTabLock } from '../tab-lock.ts';

const submission = z.object({
    version: versionNumberSchema,
    target: z.discriminatedUnion('kind', [
        ...threadTargetSchema.options,
        z.object({ kind: z.literal('reply'), threadId: z.string().min(1) }),
    ]),
    body: z.string().trim().min(1),
    activeUntil: z.number().optional(),
});

export type Submission = z.infer<typeof submission>;
const prefix = (mockupId: string) => `submission:${mockupId}:`;

/** Reserve the actual comment id before publishing the pending text to other tabs. */
export function trackSubmission(mockupId: string, value: Submission) {
    const id = randomUUID();
    const name = prefix(mockupId) + id;
    let release = () => {};
    const done = new Promise<void>((resolve) => {
        release = resolve;
    });
    const claim = () => storage.set(name, JSON.stringify({ ...value, activeUntil: leaseExpiry() }));
    // The storage event may reach a second page before this page acquires the lock.
    const stored = claim();
    if (stored)
        void withTabLock(storageKey(name), async (acrossTabs) => {
            if (storage.get(name) === null) return;
            if (!acrossTabs) return keepClaim(name, claim, done);
            storage.set(name, JSON.stringify(value));
            return done;
        });
    return {
        id,
        stored,
        finish(remove: boolean) {
            if (remove) storage.remove(name);
            release();
        },
    };
}

// Without cross-tab locks the expiring claim itself protects the send.
async function keepClaim(name: string, claim: () => void, done: Promise<void>) {
    const stopRenewing = renewLease(() => {
        if (storage.get(name) !== null) claim();
    });
    try {
        await done;
    } finally {
        stopRenewing();
    }
}

/**
 * Wait separately for each sender. Normally its record will be gone by the time we
 * acquire the lock. After an interruption check a fresh list from the original version,
 * since the POST may have reached the server after this page loaded its threads.
 */
export function recoverSubmissions(
    mockupId: string,
    version: number,
    load: (version: number, signal: AbortSignal) => Promise<Thread[]>,
    restore: (value: Submission) => boolean,
) {
    const controller = new AbortController();
    const { signal } = controller;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const start = prefix(mockupId);

    function retry(name: string, delay: number) {
        const timer = setTimeout(() => {
            timers.delete(timer);
            check(name, nextRetryDelay(delay));
        }, delay);
        timers.add(timer);
    }

    function check(name: string, delay = INITIAL_RETRY_MS) {
        void withTabLock(
            storageKey(name),
            (acrossTabs) => recover(name, delay, acrossTabs),
            signal,
        );
    }

    async function recover(name: string, delay: number, acrossTabs: boolean) {
        const raw = storage.get(name);
        if (!raw || signal.aborted) return;
        const value = readSubmission(raw);
        if (!value || value.version > version) return;
        const wait = remainingClaim(value, acrossTabs);
        if (wait > 0) return retry(name, wait);
        // Never consume an unverified submission or one replaced during the request.
        const threads = await load(value.version, signal).catch(() => undefined);
        if (signal.aborted || storage.get(name) !== raw) return;
        if (!threads) return retry(name, delay);
        const confirmed = wasSaved(threads, name.slice(start.length), value.target);
        if (!confirmed) {
            const restored = restore(value);
            if (!restored) return;
        }
        storage.remove(name);
    }

    storage.watchAdded(start, check, signal);
    for (const name of storage.names(start)) check(name);
    return () => {
        controller.abort();
        for (const timer of timers) clearTimeout(timer);
    };
}

function readSubmission(raw: string) {
    try {
        return submission.parse(JSON.parse(raw));
    } catch {
        return undefined;
    }
}

// Recovery can win the lock race with a tab that has only just started sending.
function remainingClaim(value: Submission, acrossTabs: boolean) {
    return Math.min(acrossTabs ? 100 : LEASE_MS, (value.activeUntil ?? 0) - Date.now());
}

function wasSaved(threads: Thread[], id: string, target: Submission['target']) {
    return threads.some(
        (thread) =>
            (target.kind === 'pin' && thread.id === target.id) ||
            thread.comments.some((comment) => comment.id === id),
    );
}
