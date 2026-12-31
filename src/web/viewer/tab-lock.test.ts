import { afterEach, expect, it, vi } from 'vitest';
import { withTabLock } from './tab-lock.ts';

afterEach(() => {
    vi.unstubAllGlobals();
});

it('serializes only matching local locks, including a failed holder and an aborted waiter', async () => {
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('indexedDB', undefined);
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const events: string[] = [];
    const first = withTabLock('a', async (acrossTabs) => {
        events.push(acrossTabs ? 'shared' : 'local');
        started.resolve();
        await gate.promise;
        throw new Error('Rejected');
    });
    await started.promise;
    const controller = new AbortController();
    const cancelled = withTabLock(
        'a',
        async () => {
            events.push('cancelled');
        },
        controller.signal,
    );
    const next = withTabLock('a', async () => {
        events.push('next');
    });
    await withTabLock('b', async () => {
        events.push('independent');
    });
    expect(events).toEqual(['local', 'independent']);
    controller.abort();
    gate.resolve();
    await expect(first).rejects.toThrow('Rejected');
    await Promise.all([cancelled, next]);
    await withTabLock('a', async () => {
        events.push('last');
    });
    expect(events).toEqual(['local', 'independent', 'next', 'last']);
});
