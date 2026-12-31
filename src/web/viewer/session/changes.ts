import { batch, signal } from '@preact/signals';
import { ApiError, isClientError } from '../../lib/api.ts';
import { INITIAL_RETRY_MS, nextRetryDelay } from '../../lib/retry.ts';

export type SaveState = 'idle' | 'saving' | 'saved' | 'offline';
export type LoadState = 'loading' | 'ready' | 'failed';

type ChangeResult<T> =
    { kind: 'saved'; value: T } | { kind: 'rejected'; error: ApiError; retried: boolean };

/**
 * Sends changes one at a time, in order, retrying while the server cannot be reached
 * (docs/SPEC.md §5.1): a reply must not reach the server before its thread, even when both were
 * retried while offline. Rejected writes keep their error and retry history after `onRejected`.
 *
 * Reloads of the server `State` (`load`, then `show`) wait until nothing is pending, and a state
 * loaded while a change was made is not shown, as it misses that change: it is loaded again once
 * the change is saved. One follows every rejection. What the server announces while a state loads
 * (`receive`, then `apply`) is applied again on that state, which may have been read before it.
 */
export function createChangeQueue<State, Announcement>({
    onRejected,
    load,
    show,
    apply,
}: {
    onRejected: (err: ApiError) => void;
    load: () => Promise<State>;
    show: (state: State) => void;
    apply: (announcement: Announcement) => void;
}) {
    const saveState = signal<SaveState>('idle');
    const loadState = signal<LoadState>('loading');
    let pending = 0;
    // Changes queued so far, so a reload knows whether one was made while it loaded.
    let queued = 0;
    let queue: Promise<unknown> = Promise.resolve();
    // Set by a change the server rejected since the queue last emptied.
    let rejected = false;
    // Set when the server state must be reloaded once nothing is pending.
    let stale = false;
    // Reconnecting can start a newer load before the previous one finishes. Only the newest
    // request can replace the list or report an error.
    let active: Announcement[] | undefined;

    async function reloadIfStale(): Promise<void> {
        if (!stale) return;
        loadState.value = 'loading';
        if (pending) return;
        stale = false;
        const before = queued;
        const announced: Announcement[] = [];
        active = announced;
        const loaded = await readSnapshot(load);
        if (active !== announced) return;
        active = undefined;
        if (!loaded) {
            loadState.value = 'failed';
            return;
        }
        if (queued !== before) {
            stale = true;
            return reloadIfStale();
        }
        showLoaded(loaded.state, announced);
    }

    function showLoaded(state: State, announced: Announcement[]) {
        batch(() => {
            show(state);
            announced.forEach(apply);
            loadState.value = 'ready';
        });
    }

    async function attempt<T>(send: () => Promise<T>): Promise<ChangeResult<T>> {
        let delay = INITIAL_RETRY_MS;
        let retried = false;
        for (;;) {
            const outcome = await sendOnce(send);
            if (outcome.kind === 'saved') return outcome;
            if (outcome.kind === 'rejected') {
                rejected = true;
                onRejected(outcome.error);
                return { ...outcome, retried };
            }
            retried = true;
            saveState.value = 'offline';
            await new Promise((resolve) => setTimeout(resolve, delay));
            delay = nextRetryDelay(delay);
            saveState.value = 'saving';
        }
    }

    return {
        saveState,
        loadState,

        /** Queues a change after the pending ones. */
        perform<T>(
            send: () => Promise<T>,
            onResult?: (result: ChangeResult<T>) => void,
        ): Promise<ChangeResult<T>> {
            pending++;
            queued++;
            // Queued behind a change that is waiting for the network: still offline.
            if (saveState.value !== 'offline') saveState.value = 'saving';
            const queuedChange = queue.then(async () => {
                const result = await attempt(send);
                // Settle drafts before a rejection or reconnection starts a potentially slow reload.
                onResult?.(result);
                return result;
            });
            queue = queuedChange;
            return queuedChange.finally(() => {
                pending--;
                if (pending) return;
                const failed = rejected;
                rejected = false;
                if (failed) stale = true;
                // A new save can start during the reload. Only writes own the save indicator.
                saveState.value = failed ? 'idle' : 'saved';
                return reloadIfStale();
            });
        },

        /** Keep events visible immediately, including while a failed load waits for Retry. */
        receive(announcement: Announcement) {
            active?.push(announcement);
            apply(announcement);
        },

        /** Reloads the server state now, or once the pending changes are sent. */
        resync() {
            stale = true;
            void reloadIfStale();
        },
    };
}

// A superseded request must not publish either a snapshot or a failure.
async function readSnapshot<State>(load: () => Promise<State>) {
    try {
        return { state: await load() };
    } catch {
        return undefined;
    }
}

// Only a client error is final. A proxy may return a 5xx while Loupe restarts.
async function sendOnce<T>(send: () => Promise<T>) {
    try {
        return { kind: 'saved', value: await send() } as const;
    } catch (error) {
        if (error instanceof ApiError && isClientError(error.status))
            return { kind: 'rejected', error } as const;
        return { kind: 'retry' } as const;
    }
}
