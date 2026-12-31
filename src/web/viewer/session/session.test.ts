import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SharedMockup } from '../../../shared/api/projects.ts';
import {
    createCommentRequestSchema,
    createThreadRequestSchema,
    type ShareEvent,
    type Thread,
} from '../../../shared/api/reviews.ts';
import { PIN_ANCHOR } from '../../../shared/test-fixtures.ts';
import { ANN, BOB, comment, fakeStorage, SHARED, thread } from '../../test-utils.ts';
import { newPin } from '../drafts/pin-drafts.ts';
import { createReviewSession } from './session.ts';

const EDITOR = { kind: 'editor' as const, id: 'u1', displayName: 'Andrea' };
const version = (number: number) => ({
    number,
    createdAt: '2026-10-01T00:00:00.000Z',
    contentUrl: `/s/tok/versions/${number}/content`,
});

/** A fake API server: records requests and answers like Loupe, or fails like a lost network. */
function fakeServer() {
    const threads = new Map<string, Thread>();
    const requests: string[] = [];
    const bodies: unknown[] = [];
    const state = {
        online: true,
        shared: SHARED,
        failShared: false,
        sharedHeld: undefined as Promise<void> | undefined,
        rejectNext: 0,
        /** Changes answered 503, as by a proxy while Loupe restarts. */
        unavailableNext: 0,
        versionChanged: false,
        /** Sent on the event stream, which then stays open. */
        events: [] as ShareEvent[],
        endStream: false,
        failLists: false,
        /** Holds the answers listing the threads until it resolves. */
        listHeld: undefined as Promise<void> | undefined,
    };

    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init: RequestInit = {}) => {
            const method = init.method ?? 'GET';
            if (!state.online) throw new TypeError('Failed to fetch');
            requests.push(`${method} ${url}`);
            const body = init.body ? JSON.parse(String(init.body)) : undefined;
            if (body) bodies.push(body);
            if (state.versionChanged && method !== 'GET') {
                return Response.json(
                    { error: 'version_changed', message: 'A new version is available.' },
                    { status: 409 },
                );
            }
            if (state.unavailableNext > 0 && method !== 'GET') {
                state.unavailableNext--;
                return new Response('Bad gateway', { status: 503 });
            }
            if (state.rejectNext > 0) {
                state.rejectNext--;
                return Response.json(
                    { error: 'too_many_requests', message: 'Slow down.' },
                    { status: 429 },
                );
            }
            if (url.endsWith('/events')) {
                const messages = state.events.map((e) => `data: ${JSON.stringify(e)}\n\n`);
                return new Response(
                    new ReadableStream({
                        start: (controller) => {
                            for (const message of messages) {
                                controller.enqueue(new TextEncoder().encode(message));
                            }
                            if (state.endStream) controller.close();
                        },
                    }),
                );
            }
            if (url === '/api/s/tok') {
                if (state.failShared) return new Response('Bad gateway', { status: 502 });
                const snapshot = Response.json(state.shared);
                await state.sharedHeld;
                return snapshot;
            }
            if (method === 'GET') {
                if (state.failLists) return new Response('Bad gateway', { status: 502 });
                const listed = [...threads.values()];
                await state.listHeld;
                return Response.json(listed);
            }
            const [, threadId] = /threads\/([^/]+)\/comments$/.exec(url) ?? [];
            if (threadId) {
                const existing = threads.get(threadId);
                if (!existing) return Response.json({ error: 'not_found' }, { status: 404 });
                existing.comments.push(comment(threadId, body.body, { id: body.id }));
                return Response.json(existing, { status: 201 });
            }
            const created = thread(body.id, {
                kind: body.kind,
                anchor: body.anchor ?? null,
                comments: [comment(body.id, body.comment.body, { id: body.comment.id })],
            });
            threads.set(created.id, created);
            return Response.json(created, { status: 201 });
        }),
    );
    return { threads, requests, bodies, state };
}

beforeEach(() => {
    vi.useFakeTimers();
    fakeStorage();
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('review session changes', () => {
    it('sends a pin and a reply over plain HTTP, keeping the same ids on retry', async () => {
        vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
        const server = fakeServer();
        server.state.unavailableNext = 1;
        const session = createReviewSession('tok', SHARED, 'key');

        const target = newPin(PIN_ANCHOR);
        const saved = session.createThread(target, 'Move this');
        await vi.advanceTimersByTimeAsync(1000);
        expect(await saved).toBe(true);
        const pin = createThreadRequestSchema.parse(server.bodies[0]);
        expect(pin.id).toBe(target.id);
        expect(server.bodies[1]).toEqual(pin);

        expect(await session.reply(pin.id, 'To the left')).toBe(true);
        const reply = createCommentRequestSchema.parse(server.bodies[2]);
        expect(server.threads.get(pin.id)).toMatchObject({
            kind: 'pin',
            anchor: PIN_ANCHOR,
            comments: [pin.comment, reply],
        });
        expect(new Set([pin.id, pin.comment.id, reply.id]).size).toBe(3);
    });

    it('sends changes in order, also after retrying while offline', async () => {
        const server = fakeServer();
        const session = createReviewSession('tok', SHARED, 'key');
        server.state.online = false;

        const created = session.createThread({ kind: 'general' }, 'First');
        // Let the creation fail and start backing off.
        await vi.advanceTimersByTimeAsync(2500);
        const threadId = session.threads.value[0]?.id ?? '';
        const replied = session.reply(threadId, 'Second');
        expect(session.saveState.value).toBe('offline');

        server.state.online = true;
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await created).toBe(true);
        expect(await replied).toBe(true);
        expect(server.requests).toEqual([
            'POST /api/s/tok/threads',
            `POST /api/s/tok/threads/${threadId}/comments`,
        ]);
        expect(session.threads.value[0]?.comments.map((c) => c.body)).toEqual(['First', 'Second']);
        expect(session.saveState.value).toBe('saved');
    });

    it('reports rejected changes and reloads the threads once the queue is empty', async () => {
        const server = fakeServer();
        const session = createReviewSession('tok', SHARED, 'key');
        server.state.rejectNext = 1;

        const first = session.createThread({ kind: 'general' }, 'One');
        const second = session.createThread({ kind: 'general' }, 'Two');
        expect(session.threads.value).toHaveLength(2);

        expect(await first).toBe(false);
        expect(await second).toBe(true);
        expect(session.error.value).toBe('Slow down.');
        // The reload comes after the second creation, so it keeps the saved thread.
        expect(server.requests).toEqual([
            'POST /api/s/tok/threads',
            'POST /api/s/tok/threads',
            'GET /api/s/tok/threads',
        ]);
        expect(session.threads.value.map((t) => t.comments[0]?.body)).toEqual(['Two']);
    });

    it.each([ANN, EDITOR])(
        'previews a $kind reply and restores the resolution on rejection',
        async (me) => {
            const server = fakeServer();
            const session = createReviewSession(
                'tok',
                { ...SHARED, me, canModerate: me.kind === 'editor' },
                me.kind === 'viewer' ? 'key' : null,
            );
            const resolved = thread('t1', {
                status: 'resolved',
                resolvedAt: new Date().toISOString(),
                comments: [comment('t1', 'Original')],
            });
            session.threads.value = [resolved];
            server.threads.set(resolved.id, resolved);
            server.state.rejectNext = 1;
            const pending = session.reply(resolved.id, 'Follow up');
            expect(session.threads.value).toMatchObject([
                {
                    status: me.kind === 'viewer' ? 'open' : 'resolved',
                    resolvedAt: me.kind === 'viewer' ? null : resolved.resolvedAt,
                    comments: [...resolved.comments, { author: me, body: 'Follow up' }],
                },
            ]);
            expect(await pending).toBe(false);
            expect(session.threads.value).toEqual([resolved]);
            expect(server.requests).toEqual([
                'POST /api/s/tok/threads/t1/comments',
                'GET /api/s/tok/threads',
            ]);
        },
    );

    it('keeps the ids it generated, so a new thread can be changed before it is saved', async () => {
        fakeServer();
        const session = createReviewSession('tok', SHARED, 'key');
        const created = session.createThread({ kind: 'general' }, 'Hi');
        const [optimistic] = session.threads.value;

        expect(await created).toBe(true);
        expect(session.threads.value).toMatchObject([
            { id: optimistic?.id, comments: [{ id: optimistic?.comments[0]?.id }] },
        ]);
    });

    it('keeps a submission until the server confirms the same comment on the same thread', async () => {
        const items = fakeStorage();
        const sent: string[] = [];
        vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
            sent.push(String(init.body));
            const input = createThreadRequestSchema.parse(JSON.parse(String(init.body)));
            const { id, body } = input.comment;
            const saved = comment(input.id, body, { id });
            if (sent.length === 1) return Response.json({ id: input.id });
            if (sent.length === 2)
                return Response.json(thread(input.id, { comments: [comment(input.id, 'Older')] }));
            return Response.json(
                thread(input.id, { kind: 'general', anchor: null, comments: [saved] }),
            );
        });
        const session = createReviewSession('tok', SHARED, 'key');
        const created = session.createThread({ kind: 'general' }, 'Save me');
        await vi.advanceTimersByTimeAsync(1000);
        expect(sent).toHaveLength(2);
        expect(session.saveState.value).toBe('offline');
        expect([...items.values()].some((value) => value.includes('Save me'))).toBe(true);
        await vi.advanceTimersByTimeAsync(2000);
        expect(await created).toBe(true);
        expect(sent).toEqual([sent[0], sent[0], sent[0]]);
        expect(session.threads.value[0]?.comments.map((c) => c.body)).toEqual(['Save me']);
        expect(items.size).toBe(0);
    });

    it('retries changes while the server is unavailable', async () => {
        const server = fakeServer();
        const session = createReviewSession('tok', SHARED, 'key');
        server.state.unavailableNext = 1;

        const created = session.createThread({ kind: 'general' }, 'Hi');
        await vi.advanceTimersByTimeAsync(0);
        expect(session.saveState.value).toBe('offline');
        await vi.advanceTimersByTimeAsync(1000);
        expect(await created).toBe(true);
        expect(session.error.value).toBeUndefined();
        expect(session.saveState.value).toBe('saved');
    });

    it('reloads the threads on reconnection only once the pending changes are saved', async () => {
        const server = fakeServer();
        const session = createReviewSession('tok', SHARED, 'key');
        server.state.unavailableNext = 1;
        const created = session.createThread({ kind: 'general' }, 'Hi');

        session.connect();
        await vi.advanceTimersByTimeAsync(0);
        // The server does not have the thread yet; reloading now would hide it.
        expect(session.threads.value).toHaveLength(1);
        expect(session.loaded.value).toBe(false);

        await vi.advanceTimersByTimeAsync(1000);
        expect(await created).toBe(true);
        session.disconnect();
        // No reload while the creation was retried: only after it.
        expect(server.requests).toEqual([
            'GET /api/s/tok/events',
            'POST /api/s/tok/threads',
            'GET /api/s/tok',
            'POST /api/s/tok/threads',
            'GET /api/s/tok/threads',
        ]);
        expect(session.threads.value).toHaveLength(1);
        expect(session.loaded.value).toBe(true);
    });

    it('keeps the offline warning for a new comment when an older refresh finishes', async () => {
        const server = fakeServer();
        const session = createReviewSession('tok', SHARED, 'key');
        const history = Promise.withResolvers<void>();
        server.state.listHeld = history.promise;
        server.state.unavailableNext = 1;
        const first = session.createThread({ kind: 'general' }, 'First');
        await vi.advanceTimersByTimeAsync(0);
        session.connect();
        try {
            await vi.advanceTimersByTimeAsync(1000);
            expect(server.requests).toContain('GET /api/s/tok/threads');
            server.state.unavailableNext = 1;
            const second = session.createThread({ kind: 'general' }, 'Second');
            await vi.advanceTimersByTimeAsync(0);
            expect(session.saveState.value).toBe('offline');
            history.resolve();
            await vi.advanceTimersByTimeAsync(0);
            expect(session.saveState.value).toBe('offline');
            await vi.advanceTimersByTimeAsync(1000);
            expect(await first).toBe(true);
            expect(await second).toBe(true);
            expect(session.saveState.value).toBe('saved');
        } finally {
            history.resolve();
            session.disconnect();
        }
    });

    it('does not show threads loaded while a change was made, but loads them again', async () => {
        const server = fakeServer();
        const session = createReviewSession('tok', SHARED, 'key');
        let release = () => {};
        server.state.listHeld = new Promise((resolve) => {
            release = resolve;
        });
        session.connect();
        await vi.advanceTimersByTimeAsync(0);

        // The list was read before this thread existed.
        const created = session.createThread({ kind: 'general' }, 'Hi');
        expect(await created).toBe(true);
        release();
        await vi.advanceTimersByTimeAsync(0);
        session.disconnect();
        expect(session.threads.value.map((t) => t.comments[0]?.body)).toEqual(['Hi']);
        expect(server.requests.filter((r) => r === 'GET /api/s/tok/threads')).toHaveLength(2);
    });
});

describe('late save responses', () => {
    /** Deliver changes over the stream while holding the response to a single write. */
    async function review(shared = SHARED) {
        const first = comment('t1', 'Original');
        const original = thread(first.threadId, { comments: [first] });
        const answer = Promise.withResolvers<Response>();
        const stream = new TransformStream<Uint8Array, Uint8Array>();
        const writer = stream.writable.getWriter();
        vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
            if (url.endsWith('/events')) return new Response(stream.readable);
            if (url === '/api/s/tok') return Response.json(shared);
            if (init.method === 'GET') return Response.json([original]);
            if (init.method === 'DELETE') return new Response(null, { status: 204 });
            return answer.promise;
        });
        const session = createReviewSession(
            'tok',
            shared,
            shared.me?.kind === 'editor' ? null : 'key',
        );
        session.connect();
        await vi.advanceTimersByTimeAsync(0);
        return {
            session,
            first,
            original,
            async announce(event: ShareEvent) {
                await writer.write(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
                await vi.advanceTimersByTimeAsync(0);
            },
            async finish(saved: Thread) {
                answer.resolve(Response.json(saved));
                await vi.advanceTimersByTimeAsync(0);
                session.disconnect();
                expect(session.saveState.value).toBe('saved');
            },
        };
    }

    it('keeps a newer reply when the previous reply is acknowledged', async () => {
        const { session, first, original, announce, finish } = await review();
        const saved = session.reply(original.id, 'My reply');
        const reply = session.threads.value[0]?.comments[1];
        if (!reply) throw new Error('Missing optimistic reply');
        const newer = comment(original.id, 'Another reply', { author: BOB });
        const latest = { ...original, comments: [first, reply, newer] };
        await announce({ type: 'thread', thread: latest });
        expect(session.threads.value).toEqual([latest]);
        await finish({ ...original, comments: [first, reply] });
        expect(await saved).toBe(true);
        expect(session.threads.value).toEqual([latest]);
    });

    it('keeps a subsequent edit from another tab', async () => {
        const { session, first, original, announce, finish } = await review();
        const saved = session.edit(first, 'First edit');
        const latest = { ...original, comments: [{ ...first, body: 'Second edit' }] };
        await announce({ type: 'thread', thread: latest });
        await finish({ ...original, comments: [{ ...first, body: 'First edit' }] });
        expect(await saved).toBe(true);
        expect(session.threads.value).toEqual([latest]);
    });

    it('keeps a thread open when a second editor has already reopened it', async () => {
        const { session, original, announce, finish } = await review({
            ...SHARED,
            me: EDITOR,
            canModerate: true,
        });
        session.setStatus(original.id, 'resolved');
        expect(session.threads.value[0]?.status).toBe('resolved');
        await announce({ type: 'thread', thread: original });
        await finish({ ...original, status: 'resolved', resolvedAt: new Date().toISOString() });
        expect(session.threads.value).toEqual([original]);
    });

    it('preserves a local deletion queued behind an edit', async () => {
        const { session, first, original, finish } = await review();
        const saved = session.edit(first, 'Edited');
        session.remove(first);
        expect(session.threads.value).toEqual([]);
        await finish({ ...original, comments: [{ ...first, body: 'Edited' }] });
        expect(await saved).toBe(true);
        expect(session.threads.value).toEqual([]);
    });

    it('keeps the refreshed list if the deletion was missed while disconnected', async () => {
        const pending = Promise.withResolvers<Response>();
        vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
            if (url.endsWith('/events')) return new Response(new ReadableStream());
            if (url === '/api/s/tok') return Response.json(SHARED);
            return init.method === 'GET' ? Response.json([]) : pending.promise;
        });
        const session = createReviewSession('tok', SHARED, 'key');
        const saved = session.createThread({ kind: 'general' }, 'Deleted before reconnect');
        const response = Response.json(session.threads.value[0]);
        session.connect();
        await vi.advanceTimersByTimeAsync(0);
        expect(session.loaded.value).toBe(false);
        pending.resolve(response);
        expect(await saved).toBe(true);
        session.disconnect();
        expect(session.loaded.value).toBe(true);
        expect(session.threads.value).toEqual([]);
    });

    it('still applies server values after unrelated events', async () => {
        const { session, announce, finish } = await review();
        const pin = newPin(PIN_ANCHOR);
        const saved = session.createThread(pin, 'Move this');
        const optimistic = session.threads.value.find((t) => t.id === pin.id);
        if (!optimistic) throw new Error('Missing optimistic pin');
        await announce({ type: 'thread-deleted', id: 't1' });
        await announce({ type: 'viewer', viewer: { ...BOB, displayName: 'Robert' } });
        const numbered = { ...optimistic, number: 7 };
        await finish(numbered);
        expect(await saved).toBe(true);
        expect(session.threads.value).toEqual([numbered]);
    });
});

describe('thread loading', () => {
    it('loads the history if the stream fails to open and refreshes it once connected', async () => {
        const server = fakeServer();
        const old = thread('old', { comments: [comment('old', 'History')] });
        server.threads.set(old.id, old);
        server.state.online = false;
        const session = createReviewSession('tok', SHARED, 'key');
        session.connect();
        await vi.advanceTimersByTimeAsync(0);
        expect(session.threadLoad.value).toBe('failed');
        server.state.online = true;
        session.retryThreads();
        await vi.advanceTimersByTimeAsync(0);
        expect(session.threads.value).toEqual([old]);
        expect(session.threadLoad.value).toBe('ready');
        // A deletion before the stream connects is only visible in the next list.
        server.threads.delete(old.id);
        await vi.advanceTimersToNextTimerAsync();
        session.disconnect();
        expect(session.threads.value).toEqual([]);
        expect(server.requests).toEqual([
            'GET /api/s/tok/threads',
            'GET /api/s/tok/events',
            'GET /api/s/tok/threads',
            'GET /api/s/tok',
        ]);
    });

    it('still lists the version on screen if it was replaced before the stream opened', async () => {
        const old = thread('old', { comments: [comment('old', 'History')] });
        vi.stubGlobal('fetch', async (url: string) => {
            if (url === '/api/s/tok') return Response.json({ ...SHARED, version: 2 });
            return url.endsWith('/events')
                ? Response.json({ error: 'version_changed' }, { status: 409 })
                : Response.json([old]);
        });
        const session = createReviewSession('tok', SHARED, 'key');
        session.connect();
        await vi.advanceTimersByTimeAsync(0);
        session.disconnect();
        expect(session.outdated.value).toBe(true);
        expect(session.loaded.value).toBe(false);
        expect(session.threadLoad.value).toBe('ready');
        expect(session.threads.value).toEqual([old]);
    });

    it.each([
        ['truncated JSON', '['],
        ['an empty discussion', JSON.stringify([thread('t1')])],
        [
            'a misplaced comment',
            JSON.stringify([thread('t1', { comments: [comment('t2', 'Other')] })]),
        ],
    ])('treats %s as a failed load', async (_, body) => {
        vi.stubGlobal('fetch', async (url: string) => {
            if (url === '/api/s/tok') return Response.json(SHARED);
            return url.endsWith('/events')
                ? new Response(new ReadableStream())
                : new Response(body);
        });
        const session = createReviewSession('tok', SHARED, 'key');
        session.connect();
        await vi.advanceTimersByTimeAsync(0);
        session.disconnect();
        expect(session.threadLoad.value).toBe('failed');
        expect(session.loaded.value).toBe(false);
        expect(session.threads.value).toEqual([]);
    });

    it('recovers the history automatically when the event stream reconnects after a 502', async () => {
        const server = fakeServer();
        const old = thread('old', { comments: [comment('old', 'History')] });
        const live = thread('live', { comments: [comment('live', 'New')] });
        server.threads.set(old.id, old);
        server.state.failLists = true;
        server.state.events = [{ type: 'thread', thread: live }];
        server.state.endStream = true;
        const session = createReviewSession('tok', SHARED, 'key');
        session.connect();
        await vi.advanceTimersByTimeAsync(0);
        expect(session.threadLoad.value).toBe('failed');
        expect(session.loaded.value).toBe(false);
        expect(session.threads.value).toEqual([live]);
        expect(session.error.value).toBeUndefined();
        server.state.endStream = false;
        server.state.failLists = false;
        server.state.events = [];
        server.threads.set(live.id, live);
        await vi.advanceTimersToNextTimerAsync();
        session.disconnect();
        expect(session.threadLoad.value).toBe('ready');
        expect(session.loaded.value).toBe(true);
        expect(session.threads.value).toEqual([old, live]);
        expect(server.requests).toEqual([
            'GET /api/s/tok/events',
            'GET /api/s/tok/threads',
            'GET /api/s/tok',
            'GET /api/s/tok/events',
            'GET /api/s/tok/threads',
            'GET /api/s/tok',
        ]);
    });

    it('keeps an existing list after a failed refresh and waits for pending changes on Retry', async () => {
        const server = fakeServer();
        const old = thread('old', { comments: [comment('old', 'History')] });
        server.threads.set(old.id, old);
        const session = createReviewSession('tok', SHARED, 'key');
        session.connect();
        await vi.advanceTimersByTimeAsync(0);
        server.state.failLists = true;
        session.connect();
        await vi.advanceTimersByTimeAsync(0);
        expect(session.threadLoad.value).toBe('failed');
        expect(session.threads.value).toEqual([old]);

        server.state.failLists = false;
        server.state.unavailableNext = 1;
        const sent = session.createThread({ kind: 'general' }, 'Pending');
        await vi.advanceTimersByTimeAsync(0);
        session.retryThreads();
        session.retryThreads();
        expect(session.threadLoad.value).toBe('loading');
        expect(session.saveState.value).toBe('offline');
        expect(session.threads.value).toHaveLength(2);
        const lists = () => server.requests.filter((r) => r === 'GET /api/s/tok/threads');
        expect(lists()).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(1000);
        expect(await sent).toBe(true);
        session.disconnect();
        expect(lists()).toHaveLength(3);
        expect(session.threadLoad.value).toBe('ready');
        expect(session.threads.value).toHaveLength(2);
    });

    it.each(['success', 'failure'])(
        'ignores a late %s after a newer load finished',
        async (outcome) => {
            const server = fakeServer();
            const first = Promise.withResolvers<void>();
            server.state.listHeld = first.promise;
            const session = createReviewSession('tok', SHARED, 'key');
            session.connect();
            await vi.advanceTimersByTimeAsync(0);
            const added = thread('new', { comments: [comment('new', 'Latest')] });
            server.threads.set(added.id, added);
            server.state.listHeld = undefined;
            session.connect();
            await vi.advanceTimersByTimeAsync(0);
            if (outcome === 'success') first.resolve();
            else first.reject(new TypeError('Offline'));
            await vi.advanceTimersByTimeAsync(0);
            session.disconnect();
            expect(session.threadLoad.value).toBe('ready');
            expect(session.threads.value).toEqual([added]);
        },
    );
});

describe('versions', () => {
    it('turns a newer version into a notice to reload instead of an error', async () => {
        const server = fakeServer();
        const session = createReviewSession('tok', SHARED, 'key');
        server.state.versionChanged = true;

        expect(await session.createThread({ kind: 'general' }, 'Late')).toBe(false);
        expect(session.outdated.value).toBe(true);
        expect(session.mayWrite.value).toBe(false);
        expect(session.error.value).toBeUndefined();
        expect(session.saveState.value).toBe('idle');
        // Reloaded as the server has them, for the version still shown: without the rejected one.
        expect(server.requests).toEqual(['POST /api/s/tok/threads', 'GET /api/s/tok/threads']);
        expect(session.threads.value).toEqual([]);
        // The threads of the current version never loaded here.
        expect(session.loaded.value).toBe(false);
    });
});

describe('events', () => {
    it("shows a viewer's new name on their threads, comments and presence", async () => {
        const server = fakeServer();
        const session = createReviewSession('tok', SHARED, 'key');
        await session.createThread({ kind: 'general' }, 'Hi');
        const renamed = { ...ANN, displayName: 'Annie' };
        server.state.events = [
            { type: 'presence', participants: [ANN] },
            { type: 'viewer', viewer: renamed },
        ];

        session.connect();
        await vi.advanceTimersByTimeAsync(0);
        session.disconnect();
        expect(session.loaded.value).toBe(true);
        expect(session.threads.value).toMatchObject([
            { author: renamed, comments: [{ author: renamed }] },
        ]);
        expect(session.presence.value).toEqual([renamed]);
        expect(session.me.value).toEqual(renamed);
    });

    it('keeps what was announced while the threads were loading', async () => {
        const server = fakeServer();
        const listed = thread('t1', { comments: [comment('t1', 'Before')] });
        const deleted = thread('t2', { comments: [comment('t2', 'Deleted')] });
        server.threads.set(listed.id, listed);
        server.threads.set(deleted.id, deleted);
        let release = () => {};
        server.state.listHeld = new Promise((resolve) => {
            release = resolve;
        });
        // All of it happened after the list was read, and arrives before it.
        const replied = { ...listed, comments: [...listed.comments, comment('t1', 'Reply')] };
        const added = thread('t3', { comments: [comment('t3', 'New')] });
        server.state.events = [
            { type: 'thread', thread: replied },
            { type: 'thread-deleted', id: deleted.id },
            { type: 'thread', thread: added },
        ];
        const session = createReviewSession('tok', SHARED, 'key');

        session.connect();
        await vi.advanceTimersByTimeAsync(0);
        // Shown at once, without waiting for the list.
        expect(session.loaded.value).toBe(false);
        expect(session.threads.value.map((t) => t.id).sort()).toEqual(['t1', 't3']);

        release();
        await vi.advanceTimersByTimeAsync(0);
        session.disconnect();
        expect(session.loaded.value).toBe(true);
        const bodies = Object.fromEntries(
            session.threads.value.map((t) => [t.id, t.comments.map((c) => c.body)]),
        );
        expect(bodies).toEqual({ t1: ['Before', 'Reply'], t3: ['New'] });
        // The list alone is enough: nothing is loaded again.
        expect(server.requests.filter((r) => r === 'GET /api/s/tok/threads')).toHaveLength(1);
    });

    it('stops offering an earlier version once it is deleted', async () => {
        const server = fakeServer();
        server.state.shared = { ...SHARED, version: 3, earlierVersions: [version(2), version(1)] };
        const session = createReviewSession('tok', server.state.shared, 'key');
        server.state.events = [{ type: 'version-deleted', number: 2 }];

        session.connect();
        await vi.advanceTimersByTimeAsync(0);
        session.disconnect();
        expect(session.shared.value.earlierVersions).toEqual([version(1)]);
    });
});

describe('recovering missed mockup changes', () => {
    const shown = { ...SHARED, version: 3, earlierVersions: [version(2), version(1)] };

    it('retries a transient failure of the link check independently of the stream and comments', async () => {
        const { state, requests } = fakeServer();
        state.shared = { ...shown, archived: true };
        state.failShared = true;
        const session = createReviewSession('tok', shown, 'key');
        session.connect();
        await vi.advanceTimersByTimeAsync(0);
        expect(session.threadLoad.value).toBe('ready');
        expect(session.shared.value).toEqual(shown);
        state.failShared = false;
        await vi.advanceTimersToNextTimerAsync();
        expect(session.shared.value).toEqual(state.shared);
        expect(requests).toEqual([
            'GET /api/s/tok/events',
            'GET /api/s/tok/threads',
            'GET /api/s/tok',
            'GET /api/s/tok',
        ]);
        state.failShared = true;
        await session.refreshShared();
        session.disconnect();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(requests).toHaveLength(5);
    });

    it('updates the controls and comparisons on an automatic reconnect even if comments fail', async () => {
        const { state } = fakeServer();
        state.shared = shown;
        state.endStream = true;
        const session = createReviewSession('tok', shown, 'key');
        session.connect();
        await vi.advanceTimersByTimeAsync(0);
        expect(session.canWrite.value).toBe(true);

        state.endStream = false;
        state.failLists = true;
        state.shared = { ...shown, archived: true, earlierVersions: [version(1)] };
        await vi.advanceTimersToNextTimerAsync();
        expect(session.threadLoad.value).toBe('failed');
        expect(session.canWrite.value).toBe(false);
        expect(session.shared.value).toEqual(state.shared);
        session.disconnect();
    });

    it('keeps new live changes when the link response arrives late', async () => {
        const { state } = fakeServer();
        const held = Promise.withResolvers<void>();
        state.shared = { ...shown, archived: true };
        state.sharedHeld = held.promise;
        state.events = [
            { type: 'archived', archived: false },
            { type: 'version-deleted', number: 2 },
        ];
        const session = createReviewSession('tok', shown, 'key');
        session.connect();
        await vi.advanceTimersByTimeAsync(0);
        expect(session.shared.value.earlierVersions).toEqual([version(1)]);
        held.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(session.canWrite.value).toBe(true);
        expect(session.shared.value.earlierVersions).toEqual([version(1)]);
        session.disconnect();
    });

    it('keeps the latest focus check when an earlier check and comment load finish later', async () => {
        const { state } = fakeServer();
        const held = Promise.withResolvers<void>();
        state.shared = { ...shown, archived: true };
        state.listHeld = held.promise;
        state.sharedHeld = held.promise;
        state.events = [{ type: 'archived', archived: true }];
        const session = createReviewSession('tok', shown, 'key');
        session.connect();
        await vi.advanceTimersByTimeAsync(0);
        expect(session.canWrite.value).toBe(false);
        state.sharedHeld = undefined;
        state.shared = { ...shown, earlierVersions: [] };
        await session.refreshShared();
        expect(session.canWrite.value).toBe(true);
        held.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(session.threadLoad.value).toBe('ready');
        expect(session.shared.value).toEqual(state.shared);
        session.disconnect();
    });

    it('keeps the current document and version when a newer one is detected on focus', async () => {
        const { state } = fakeServer();
        state.shared = {
            ...shown,
            version: 4,
            contentUrl: '/new-document',
            earlierVersions: [version(3), version(1)],
        };
        const session = createReviewSession('tok', shown, 'key');
        await session.refreshShared();
        expect(session.outdated.value).toBe(true);
        expect(session.mayWrite.value).toBe(false);
        expect(session.shared.value).toEqual({ ...shown, earlierVersions: [version(1)] });
    });
});

describe('refreshShared', () => {
    /** Checks the identity while the server sees `me`; resolves to whether the page reloaded. */
    async function check(shown: SharedMockup['me'], me: SharedMockup['me']) {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => Response.json({ ...SHARED, me })),
        );
        const reload = vi.fn();
        vi.stubGlobal('location', { reload });
        await createReviewSession('tok', { ...SHARED, me: shown }, null).refreshShared();
        return reload.mock.calls.length > 0;
    }

    it('reloads once another tab signed in or out', async () => {
        expect(await check(null, EDITOR)).toBe(true);
        expect(await check(ANN, EDITOR)).toBe(true);
        expect(await check(EDITOR, ANN)).toBe(true);
        expect(await check(EDITOR, null)).toBe(true);
    });

    it('stays when the server sees the identity shown', async () => {
        expect(await check(null, null)).toBe(false);
        expect(await check(ANN, { ...ANN, displayName: 'Ann B.' })).toBe(false);
        expect(await check(EDITOR, EDITOR)).toBe(false);
    });
});
