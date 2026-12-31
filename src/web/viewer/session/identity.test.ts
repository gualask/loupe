import { signal } from '@preact/signals';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SharedMockup } from '../../../shared/api/projects.ts';
import { ANN, fakeStorage, SHARED } from '../../test-utils.ts';
import { createIdentity, loadSharedMockup } from './identity.ts';

afterEach(() => {
    vi.unstubAllGlobals();
});

/** A browser that has not commented yet, with its own storage and a server that names it. */
function newcomer({ stored = {}, mayAct = true } = {}) {
    const items = fakeStorage(stored);
    const registered: string[] = [];
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init: RequestInit = {}) => {
            const { displayName } = JSON.parse(String(init.body));
            if (url.endsWith('/viewers/me')) return Response.json({ ...ANN, displayName });
            registered.push(displayName);
            const viewer = { ...ANN, displayName: displayName || 'Anonymous Fox' };
            return Response.json({ key: 'k', viewer }, { status: 201 });
        }),
    );
    const shared = signal<SharedMockup>({ ...SHARED, me: null });
    const onJoined = vi.fn();
    const onIdentityChanged = vi.fn();
    const onError = vi.fn();
    const identity = createIdentity({
        base: '/s/tok',
        shared,
        key: null,
        mayAct: () => mayAct,
        headers: () => ({}),
        onJoined,
        onIdentityChanged,
        onError,
    });
    return { items, registered, shared, identity, onJoined, onIdentityChanged, onError };
}

describe('viewer identity', () => {
    it('can join on this page even when the browser blocks coordination and storage', async () => {
        const { identity, registered } = newcomer();
        vi.stubGlobal('navigator', {
            locks: { request: () => Promise.reject(new DOMException('Denied', 'SecurityError')) },
        });
        vi.stubGlobal('indexedDB', undefined);
        vi.stubGlobal('localStorage', undefined);
        expect(await identity.join()).toBe(true);
        expect(await identity.join()).toBe(true);
        expect(registered).toEqual(['']);
        expect(identity.keyHeader()).toEqual({ 'x-loupe-viewer': 'k' });
    });

    it('leaves a stored key in place if its verification fails and retries on the next action', async () => {
        const { identity, items, onError } = newcomer({ stored: { 'loupe:viewer:m1': 'k' } });
        const fetch = vi
            .fn()
            .mockRejectedValueOnce(new TypeError('Offline'))
            .mockResolvedValueOnce(Response.json(SHARED));
        vi.stubGlobal('fetch', fetch);
        expect(await identity.join()).toBe(false);
        expect(items.get('loupe:viewer:m1')).toBe('k');
        expect(onError).toHaveBeenCalledOnce();
        expect(await identity.join()).toBe(true);
        expect(fetch).toHaveBeenCalledTimes(2);
        for (const [url, init] of fetch.mock.calls) {
            expect(url).toBe('/api/s/tok');
            expect(init).toMatchObject({ method: 'GET', headers: { 'x-loupe-viewer': 'k' } });
        }
        expect(identity.nameHint.value).toBe(false);
    });

    it('replaces an unknown key only after the server confirms the tab is a guest', async () => {
        const { items, registered, identity } = newcomer({ stored: { 'loupe:viewer:m1': 'old' } });
        vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...SHARED, me: null }));
        expect(await identity.join()).toBe(true);
        expect(registered).toEqual(['']);
        expect(items.get('loupe:viewer:m1')).toBe('k');
    });

    it('does not repeat a rejected registration while falling back between lock mechanisms', async () => {
        const { identity, registered } = newcomer();
        vi.mocked(fetch).mockResolvedValueOnce(
            Response.json({ error: 'too_many_requests' }, { status: 429 }),
        );
        expect(await identity.join()).toBe(false);
        expect(fetch).toHaveBeenCalledOnce();
        expect(await identity.join()).toBe(true);
        expect(registered).toEqual(['']);
    });

    it('requests a fresh session when a link check finds another account', async () => {
        const { identity, shared, onJoined, onIdentityChanged } = newcomer();
        const editor = { kind: 'editor', id: 'editor-id', displayName: 'Editor' };
        vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...SHARED, me: editor }));
        expect(await identity.reconcileIdentity()).toBeUndefined();
        expect(onIdentityChanged).toHaveBeenCalledOnce();
        expect(onJoined).not.toHaveBeenCalled();
        expect(shared.value.me).toBeNull();
    });

    it('ignores a late guest check after joining and never reloads over the new identity', async () => {
        const { identity, shared, onJoined, onIdentityChanged } = newcomer();
        const held = Promise.withResolvers<Response>();
        vi.mocked(fetch).mockReturnValueOnce(held.promise);
        const checking = identity.reconcileIdentity();
        await identity.join();
        held.resolve(Response.json({ ...SHARED, me: null }));
        await checking;
        expect(onIdentityChanged).not.toHaveBeenCalled();
        expect(shared.value.me?.id).toBe(ANN.id);
        expect(onJoined).toHaveBeenCalledOnce();
    });

    it('preserves a replacement key during a slow check of a regenerated link', async () => {
        const items = fakeStorage({ 'loupe:viewer:m1': 'expired' });
        const guest = { ...SHARED, me: null };
        vi.stubGlobal(
            'fetch',
            vi
                .fn()
                .mockResolvedValueOnce(Response.json(guest))
                .mockImplementationOnce(async () => {
                    items.set('loupe:viewer:m1', 'new');
                    return Response.json(guest);
                }),
        );
        await loadSharedMockup('new-link');
        expect(items.get('loupe:viewer:m1')).toBe('new');
    });

    it('joins under a generated name once, and invites the viewer to choose one', async () => {
        const { items, registered, shared, identity, onJoined } = newcomer();
        expect(await Promise.all([identity.join(), identity.join()])).toEqual([true, true]);
        expect(registered).toEqual(['']);
        expect(shared.value.me?.displayName).toBe('Anonymous Fox');
        expect(identity.keyHeader()).toEqual({ 'x-loupe-viewer': 'k' });
        expect(items.get('loupe:viewer:m1')).toBe('k');
        expect(onJoined).toHaveBeenCalledOnce();
        expect(identity.nameHint.value).toBe(true);

        identity.dismissNameHint();
        expect(identity.nameHint.value).toBe(false);
        expect(items.get('loupe:name-hint')).toBe('dismissed');
    });

    it('joins under the name chosen on an earlier mockup, without the invitation', async () => {
        const { registered, shared, identity } = newcomer({ stored: { 'loupe:name': 'Gino' } });
        await identity.join();
        expect(registered).toEqual(['Gino']);
        expect(shared.value.me?.displayName).toBe('Gino');
        expect(identity.nameHint.value).toBe(false);
    });

    it('does not invite again a viewer who dismissed the invitation', async () => {
        const { identity } = newcomer({ stored: { 'loupe:name-hint': 'dismissed' } });
        await identity.join();
        expect(identity.nameHint.value).toBe(false);
    });

    it('does not join where changes are not accepted', async () => {
        const { registered, identity } = newcomer({ mayAct: false });
        expect(await identity.join()).toBe(false);
        expect(registered).toEqual([]);
    });

    it('renames rather than joins again when a join is under way', async () => {
        const { registered, shared, identity } = newcomer();
        await Promise.all([identity.join(), identity.setName('Gino')]);
        expect(registered).toEqual(['']);
        expect(shared.value.me?.displayName).toBe('Gino');
    });

    it('remembers the chosen name when its own live event arrives before the response', async () => {
        const { items, shared, identity } = newcomer();
        await identity.join();
        vi.mocked(fetch).mockImplementationOnce(async () => {
            shared.value = { ...shared.value, me: ANN };
            return Response.json(ANN);
        });
        await identity.setName(ANN.displayName);
        expect(shared.value.me).toBe(ANN);
        expect(items.get('loupe:name')).toBe(ANN.displayName);
        expect(identity.nameHint.value).toBe(false);
    });

    it('remembers a chosen name for the next mockups', async () => {
        const { items, registered, identity } = newcomer();
        await identity.setName('Gino');
        expect(registered).toEqual(['Gino']);
        expect(items.get('loupe:name')).toBe('Gino');
        expect(items.get('loupe:name-hint')).toBe('dismissed');
    });
});
