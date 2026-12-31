import { afterEach, describe, expect, it, vi } from 'vitest';
import { PIN_ANCHOR } from '../../../shared/test-fixtures.ts';
import { comment, fakeStorage, SHARED, thread } from '../../test-utils.ts';
import { LEASE_MS } from '../tab-lock.ts';
import { createDraftBoxes } from './drafts.ts';
import { newPin } from './pin-drafts.ts';
import { recoverSubmissions, type Submission } from './submissions.ts';

const drafts = createDraftBoxes('m1');

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

const name = (id: string) => `loupe:submission:m1:${id}`;
const general: Submission = { target: { kind: 'general' }, version: 1, body: 'Same text' };
const reply: Submission = { ...general, target: { kind: 'reply', threadId: 't1' } };
const pin: Submission = { ...general, target: newPin(PIN_ANCHOR) };

describe('submission recovery', () => {
    it('does not steal an active submission if another tab gets the lock first', async () => {
        vi.useFakeTimers();
        const items = fakeStorage();
        const grant = Promise.withResolvers<void>();
        let requests = 0;
        vi.stubGlobal('navigator', {
            locks: {
                async request(_name: string, _options: LockOptions, run: () => Promise<void>) {
                    if (++requests === 1) await grant.promise;
                    await run();
                },
            },
        });
        const sender = drafts.send(SHARED.version, general.target, general.body);
        const load = vi.fn(async () => []);
        const restore = vi.fn(() => true);
        const stop = recoverSubmissions('m1', 1, load, restore);
        await vi.advanceTimersByTimeAsync(0);
        expect(requests).toBe(2);
        expect(items.has(name(sender.id))).toBe(true);
        // Even a very fast HTTP response can arrive before the first lock grant.
        sender.settle(true);
        grant.resolve();
        await vi.advanceTimersByTimeAsync(LEASE_MS);
        stop();
        expect(items.size).toBe(0);
        expect(load).not.toHaveBeenCalled();
        expect(restore).not.toHaveBeenCalled();
    });

    it('respects a live sender with only local storage, then recovers after expiry', async () => {
        vi.useFakeTimers();
        vi.stubGlobal('navigator', {});
        vi.stubGlobal('indexedDB', undefined);
        const key = name(crypto.randomUUID());
        const items = fakeStorage({
            [key]: JSON.stringify({ ...general, activeUntil: Date.now() + LEASE_MS }),
        });
        const load = vi.fn(async () => []);
        const restore = vi.fn(() => true);
        const stop = recoverSubmissions('m1', 1, load, restore);
        await vi.advanceTimersByTimeAsync(LEASE_MS - 1);
        expect(load).not.toHaveBeenCalled();
        items.set(key, JSON.stringify({ ...general, activeUntil: Date.now() + LEASE_MS }));
        await vi.advanceTimersByTimeAsync(1);
        expect(load).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(LEASE_MS);
        stop();
        expect(restore).toHaveBeenCalledOnce();
        expect(items.size).toBe(0);
    });

    it.each([general, reply, pin])(
        'leaves a live $target.kind submission to its owner',
        async (value) => {
            vi.useFakeTimers();
            const items = fakeStorage();
            const sending = drafts.send(SHARED.version, value.target, value.body);
            const load = vi.fn(async () => []);
            const restore = vi.fn(() => true);
            const stop = recoverSubmissions('m1', 1, load, restore);
            await vi.advanceTimersByTimeAsync(60_000);
            expect(items.has(name(sending.id))).toBe(true);
            sending.settle(true);
            await vi.advanceTimersByTimeAsync(0);
            stop();
            expect(items.size).toBe(0);
            expect(load).not.toHaveBeenCalled();
            expect(restore).not.toHaveBeenCalled();
        },
    );

    it.each([general, reply, pin])(
        'recognizes a saved $target.kind on its original version by id',
        async (value) => {
            const id = crypto.randomUUID();
            const items = fakeStorage({ [name(id)]: JSON.stringify(value) });
            const load = vi.fn(async () => [
                thread('t1', { comments: [comment('t1', 'Edited later', { id })] }),
            ]);
            const restore = vi.fn(() => true);
            const stop = recoverSubmissions('m1', 2, load, restore);
            await vi.waitFor(() => expect(items.size).toBe(0));
            stop();
            expect(load).toHaveBeenCalledWith(1, expect.any(AbortSignal));
            expect(restore).not.toHaveBeenCalled();
        },
    );

    it('recovers once across two tabs even if a different comment has identical text', async () => {
        const items = fakeStorage({ [name(crypto.randomUUID())]: JSON.stringify(reply) });
        const load = vi.fn(async () => [thread('t1', { comments: [comment('t1', reply.body)] })]);
        const restore = vi.fn(() => true);
        const stopA = recoverSubmissions('m1', 1, load, restore);
        const stopB = recoverSubmissions('m1', 1, load, restore);
        await vi.waitFor(() => expect(items.size).toBe(0));
        stopA();
        stopB();
        expect(restore).toHaveBeenCalledExactlyOnceWith(reply);
    });

    it('waits through a failed verification and retains the submission if recovery cannot write', async () => {
        vi.useFakeTimers();
        const items = fakeStorage({ [name(crypto.randomUUID())]: JSON.stringify(pin) });
        const load = vi.fn(async () => []).mockRejectedValueOnce(new TypeError('Offline'));
        const restore = vi.fn(() => false);
        const stop = recoverSubmissions('m1', 1, load, restore);
        await vi.advanceTimersByTimeAsync(0);
        expect(restore).not.toHaveBeenCalled();
        await vi.advanceTimersToNextTimerAsync();
        expect(restore).toHaveBeenCalledExactlyOnceWith(pin);
        expect(items.size).toBe(1);
        stop();
    });
});
