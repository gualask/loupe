import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSharedMockup } from '../../../server/test-utils.ts';
import { fakeStorage } from '../../test-utils.ts';
import { loadSharedMockup } from './identity.ts';
import { createReviewSession } from './session.ts';

afterEach(() => {
    vi.unstubAllGlobals();
});

/** Two tabs with separate sessions and one browser's storage, talking to the real routes. */
async function browser() {
    const { t, token, editor, mockup, base } = await createSharedMockup();
    fakeStorage();
    let registrations = 0;
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
        if (url === `${base}/viewers`) registrations++;
        return t.app.request(url, {
            ...init,
            headers: { origin: t.config.publicUrl, ...init.headers },
        });
    });
    async function tab() {
        const { shared, key } = await loadSharedMockup(token);
        return createReviewSession(token, shared, key);
    }
    return {
        tab,
        registrations: () => registrations,
        reviewers: async () => (await editor.get(`/api/mockups/${mockup.id}/reviewers`)).body,
    };
}

describe('one viewer per browser and mockup', () => {
    it('keeps the newer name when a previous rename response arrives after the live update', async () => {
        const { tab } = await browser();
        const first = await tab();
        await first.identity.join();
        await first.createThread({ kind: 'general' }, 'One');
        const second = await tab();
        const request = fetch;
        const held = Promise.withResolvers<void>();
        const processed = Promise.withResolvers<void>();
        vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
            const response = await request(url, init);
            if (init.method === 'PATCH' && JSON.parse(String(init.body)).displayName === 'First') {
                processed.resolve();
                await held.promise;
            }
            return response;
        });
        first.connect();
        try {
            await vi.waitFor(() => expect(first.threadLoad.value).toBe('ready'));
            const delayed = first.identity.setName('First');
            await processed.promise;
            await second.identity.setName('Second');
            await vi.waitFor(() => expect(first.me.value?.displayName).toBe('Second'));
            held.resolve();
            await delayed;
            expect(first.me.value).toEqual(second.me.value);
            expect(first.threads.value[0]?.comments[0]?.author).toEqual(second.me.value);
            expect(localStorage.getItem('loupe:name')).toBe('Second');
        } finally {
            held.resolve();
            first.disconnect();
            second.disconnect();
        }
    });

    it('keeps both comments editable after two simultaneous first actions and a reload', async () => {
        const { tab, registrations, reviewers } = await browser();
        const [first, second] = await Promise.all([tab(), tab()]);
        expect(registrations()).toBe(0);
        try {
            expect(await Promise.all([first.identity.join(), second.identity.join()])).toEqual([
                true,
                true,
            ]);
            expect(registrations()).toBe(1);
            expect(second.me.value).toEqual(first.me.value);
            await Promise.all([
                first.createThread({ kind: 'general' }, 'One'),
                second.createThread({ kind: 'general' }, 'Two'),
            ]);
            expect(await reviewers()).toMatchObject([
                { viewer: first.me.value, threads: { open: 2, resolved: 0 } },
            ]);
        } finally {
            first.disconnect();
            second.disconnect();
        }

        const reloaded = await tab();
        expect(reloaded.me.value).toEqual(first.me.value);
        reloaded.connect();
        try {
            await vi.waitFor(() => expect(reloaded.threads.value).toHaveLength(2));
            for (const thread of reloaded.threads.value) {
                const comment = thread.comments[0];
                if (!comment) throw new Error('Missing first comment');
                expect(await reloaded.edit(comment, `${comment.body} edited`)).toBe(true);
            }
            expect(reloaded.threads.value.map((t) => t.comments[0]?.body)).toEqual(
                expect.arrayContaining(['One edited', 'Two edited']),
            );
        } finally {
            reloaded.disconnect();
        }
    });

    it('renames the existing viewer when another tab has joined in the meantime', async () => {
        const { tab, registrations, reviewers } = await browser();
        const [first, second] = await Promise.all([tab(), tab()]);
        try {
            await first.identity.join();
            await second.identity.setName('Gino');
            expect(registrations()).toBe(1);
            expect(await reviewers()).toMatchObject([
                { viewer: { id: first.me.value?.id, displayName: 'Gino' } },
            ]);
        } finally {
            first.disconnect();
            second.disconnect();
        }
    });
});
