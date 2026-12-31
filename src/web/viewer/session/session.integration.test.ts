import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createSharedMockup, newThread } from '../../../server/test-utils.ts';
import type { Thread } from '../../../shared/api/reviews.ts';
import { PIN_ANCHOR } from '../../../shared/test-fixtures.ts';
import { fakeStorage } from '../../test-utils.ts';
import { newPin } from '../drafts/pin-drafts.ts';
import { recoverSubmissions } from '../drafts/submissions.ts';
import { createReviewSession } from './session.ts';

beforeEach(() => {
    fakeStorage();
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it('recovers a missed unarchive and comparison deletion when the stream opens', async () => {
    const { t, editor, viewer, token, base, mockup, uploadVersion } = await createSharedMockup();
    const { client, key } = await viewer('Anna');
    await uploadVersion();
    const path = `/api/mockups/${mockup.id}`;
    await editor.patch(path, { archived: true });
    const session = createReviewSession(token, (await client.get(base)).body, key);
    expect(session.mayWrite.value).toBe(false);
    expect(session.shared.value.earlierVersions).toMatchObject([{ number: 1 }]);

    // Both changes happen in the gap between reading the link and opening its stream.
    expect((await editor.patch(path, { archived: false })).status).toBe(200);
    expect((await editor.delete(`${path}/versions/1`)).status).toBe(204);
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => t.app.request(url, init));
    session.connect();
    try {
        await vi.waitFor(() => {
            expect(session.loaded.value).toBe(true);
            expect(session.mayWrite.value).toBe(true);
            expect(session.shared.value.earlierVersions).toEqual([]);
        });
        expect(session.shared.value).toEqual((await client.get(base)).body);
    } finally {
        session.disconnect();
    }
});

it.each(['delayed', 'truncated', 'truncated and disconnected'])(
    'keeps a thread deleted when its creation response is %s',
    async (delivery) => {
        const { t, editor, viewer, token, base } = await createSharedMockup();
        const { client, key } = await viewer('Anna');
        const session = createReviewSession(token, (await client.get(base)).body, key);
        const created = Promise.withResolvers<Thread>();
        const release = Promise.withResolvers<void>();
        vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
            const response = await t.app.request(url, {
                ...init,
                headers: { origin: t.config.publicUrl, ...init.headers },
            });
            if (url === `${base}/threads` && init.method === 'POST' && response.status === 201) {
                created.resolve(await response.clone().json());
                await release.promise;
                if (delivery !== 'delayed') return new Response('{', { status: 201 });
            }
            return response;
        });

        session.connect();
        try {
            await vi.waitFor(() => expect(session.loaded.value).toBe(true));
            const saved = session.createThread({ kind: 'general' }, 'Check this');
            const thread = await created.promise;
            expect(session.threads.value).toMatchObject([{ id: thread.id }]);
            const disconnected = delivery === 'truncated and disconnected';
            if (disconnected) session.disconnect();
            const deletion = await editor.delete(`${base}/comments/${thread.comments[0]?.id}`);
            expect(deletion.status).toBe(204);
            if (!disconnected) await vi.waitFor(() => expect(session.threads.value).toEqual([]));

            release.resolve();
            // The post succeeded, so the composer can discard the draft.
            expect(await saved).toBe(true);
            expect((await client.get(`${base}/threads`)).body).toEqual([]);
            expect(session.threads.value).toEqual([]);
            expect(session.drafts.general.read()).toBe('');
            expect(localStorage.length).toBe(0);
            expect(session.error.value).toBeUndefined();
        } finally {
            release.resolve();
            session.disconnect();
        }
    },
);

it.each([
    { kind: 'general', delivered: true },
    { kind: 'pin', delivered: true },
    { kind: 'reply', delivered: true },
    { kind: 'general', delivered: false },
])(
    'checks the original version after a retried $kind crosses an upload (delivered: $delivered)',
    async ({ kind, delivered }) => {
        const { t, editor, viewer, token, base, uploadVersion } = await createSharedMockup();
        const { client, key } = await viewer('Anna');
        const session = createReviewSession(token, (await client.get(base)).body, key);
        const original = newThread('Original');
        if (kind === 'reply') await editor.post(`${base}/threads`, original);

        let attempts = 0;
        vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
            const send = () =>
                t.app.request(url, {
                    ...init,
                    headers: { origin: t.config.publicUrl, ...init.headers },
                });
            if (init.method !== 'POST' || ++attempts > 1) return send();
            if (!delivered) return new Response(null, { status: 502 });
            const response = await send();
            return new Response('{', { status: response.status });
        });

        vi.useFakeTimers();
        const body = 'Check this';
        const sent =
            kind === 'reply'
                ? session.reply(original.id, body)
                : session.createThread(
                      kind === 'pin' ? newPin(PIN_ANCHOR) : { kind: 'general' },
                      body,
                  );
        await vi.waitFor(() => expect(session.saveState.value).toBe('offline'));
        await uploadVersion();
        await vi.advanceTimersByTimeAsync(1000);
        await sent;
        vi.useRealTimers();
        expect(attempts).toBe(2);
        expect(session.outdated.value).toBe(true);
        expect(session.threads.value[0]?.comments.at(-1)?.body).toBe(delivered ? body : undefined);
        expect((await client.get(`${base}/threads`)).body).toEqual([]);

        const next = createReviewSession(token, (await client.get(base)).body, key);
        const { mockupId, version } = next.shared.value;
        const restore = vi.fn(() => true);
        const stop = recoverSubmissions(mockupId, version, next.loadThreads, restore);
        try {
            await vi.waitFor(() => expect(localStorage.length).toBe(0));
            if (delivered) expect(restore).not.toHaveBeenCalled();
            else
                expect(restore).toHaveBeenCalledExactlyOnceWith({
                    version: 1,
                    target: { kind: 'general' },
                    body,
                });
        } finally {
            stop();
        }
    },
);
