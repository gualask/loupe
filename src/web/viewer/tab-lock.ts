import { randomUUID } from '../lib/uuid.ts';

// Outside secure contexts Web Locks are unavailable. A short-lived IndexedDB record lets
// two tabs compete for the same lock in a single read/write transaction. Only the tab
// holding the record can release it. Expiry lets another tab recover after a crash.
const STORE = 'registrations';
export const LEASE_MS = 15_000;
export const leaseExpiry = () => Date.now() + LEASE_MS;

export function renewLease(renew: () => void) {
    const timer = setInterval(renew, LEASE_MS / 3);
    return () => clearInterval(timer);
}

function openDatabase() {
    return new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('loupe-viewer-registration', 1);
        request.onupgradeneeded = () => request.result.createObjectStore(STORE);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

function updateLease(db: IDBDatabase, name: string, owner: string, release = false) {
    return new Promise<boolean>((resolve, reject) => {
        const transaction = db.transaction(STORE, 'readwrite');
        const store = transaction.objectStore(STORE);
        const read = store.get(name);
        let acquired = false;
        read.onsuccess = () => {
            const lease = read.result;
            if (release) {
                if (lease?.owner === owner) store.delete(name);
            } else if (!lease || lease.owner === owner || lease.expires <= Date.now()) {
                store.put({ owner, expires: leaseExpiry() }, name);
                acquired = true;
            }
        };
        transaction.oncomplete = () => resolve(acquired);
        transaction.onabort = () => reject(transaction.error);
    });
}

async function acquireLease(name: string, signal?: AbortSignal) {
    const owner = randomUUID();
    const db = await openDatabase();
    try {
        while (!(await updateLease(db, name, owner))) {
            signal?.throwIfAborted();
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
    } catch (error) {
        db.close();
        throw error;
    }
    const stopRenewing = renewLease(() => {
        void updateLease(db, name, owner).catch(stopRenewing);
    });
    return async () => {
        stopRenewing();
        await updateLease(db, name, owner, true).finally(() => db.close());
    };
}

/** Release on completion or tab closure. Tell the caller if only this document is coordinated. */
export async function withTabLock(
    name: string,
    work: (acrossTabs: boolean) => Promise<void>,
    signal?: AbortSignal,
) {
    // A browser may expose Web Locks but deny access. Never repeat work that already started.
    let started = false;
    try {
        if (navigator.locks) {
            return await navigator.locks.request(name, { signal }, () => {
                started = true;
                return work(true);
            });
        }
    } catch (error) {
        if (signal?.aborted) return;
        if (started) throw error;
    }

    const release = await acquireLease(name, signal).catch(() => undefined);
    if (!release) return runLocally(name, work, signal);
    try {
        if (!signal?.aborted) await work(true);
    } finally {
        await release().catch(() => {});
    }
}

// One queue per name in this document, shared even across independently mounted reviews.
const local = new Map<string, Promise<void>>();

async function runLocally(
    name: string,
    work: (acrossTabs: boolean) => Promise<void>,
    signal?: AbortSignal,
) {
    if (signal?.aborted) return;
    const previous = local.get(name) ?? Promise.resolve();
    const current = previous.then(() => (signal?.aborted ? undefined : work(false)));
    const done = current.catch(() => {});
    local.set(name, done);
    try {
        await current;
    } finally {
        if (local.get(name) === done) local.delete(name);
    }
}
