import { describe, expect, it } from 'vitest';
import { PIN_ANCHOR } from '../../shared/test-fixtures.ts';
import { findThread } from '../db/threads.ts';
import { createSharedMockup, later, newThread, openStream } from '../test-utils.ts';

describe('threads', () => {
    it('creates pin and general threads with their first comment', async () => {
        const { t, base, viewer } = await createSharedMockup();
        const alice = await viewer('Alice');
        const id = crypto.randomUUID();
        const commentId = crypto.randomUUID();

        const created = await alice.client.post(`${base}/threads`, {
            id,
            kind: 'pin',
            anchor: PIN_ANCHOR,
            comment: { id: commentId, body: ' Make this bigger ' },
        });
        expect(created.status).toBe(201);
        expect(created.body).toEqual({
            id,
            kind: 'pin',
            number: 1,
            anchor: PIN_ANCHOR,
            status: 'open',
            resolvedAt: null,
            author: alice.viewer,
            createdAt: expect.any(String),
            comments: [
                {
                    id: commentId,
                    threadId: id,
                    author: alice.viewer,
                    body: 'Make this bigger',
                    createdAt: expect.any(String),
                    editedAt: null,
                    deleted: false,
                },
            ],
        });

        const general = await alice.client.post(`${base}/threads`, newThread('Nice overall'));
        expect(general.body).toMatchObject({ kind: 'general', number: null, anchor: null });

        // Anyone with the link reads the threads, even before choosing a name.
        const listed = await t.client().get(`${base}/threads`);
        expect(listed.body).toEqual([created.body, general.body]);
    });

    it('treats a retried creation as success and rejects reused ids', async () => {
        const { base, viewer } = await createSharedMockup();
        const alice = await viewer('Alice');
        const bob = await viewer('Bob');
        const thread = newThread('Hi');

        const first = await alice.client.post(`${base}/threads`, thread);
        const retry = await alice.client.post(`${base}/threads`, thread);
        expect(retry).toMatchObject({ status: 200, body: first.body });
        expect((await bob.client.post(`${base}/threads`, thread)).status).toBe(409);
        const reusedThread = newThread('Another comment', { id: thread.id });
        const conflict = await alice.client.post(`${base}/threads`, reusedThread);
        expect(conflict.status).toBe(409);
        expect(conflict.body).toEqual({
            error: 'conflict',
            message: 'This conflicts with something that already exists. Reload and retry.',
        });
        const reusedComment = { ...thread, id: crypto.randomUUID() };
        expect((await alice.client.post(`${base}/threads`, reusedComment)).status).toBe(409);
        expect((await alice.client.get(`${base}/threads`)).body).toHaveLength(1);
    });

    it('recognizes a deleted pin by its original creator and first comment, even if a reply was deleted last', async () => {
        const { base, viewer, editor, mockup } = await createSharedMockup();
        const { client } = await viewer();
        const path = `${base}/threads`;
        const pin = newThread('Here', { anchor: PIN_ANCHOR });
        const reply = { id: crypto.randomUUID(), body: 'Thanks' };
        await client.post(path, pin);
        await editor.post(`${path}/${pin.id}/comments`, reply);
        await editor.delete(`${base}/comments/${pin.comment.id}`);
        await editor.delete(`${base}/comments/${reply.id}`);

        expect(await client.post(path, pin)).toMatchObject({
            status: 410,
            body: { error: 'thread_deleted', message: 'This thread was saved and later deleted.' },
        });
        expect((await client.post(path, { ...pin, comment: reply })).status).toBe(409);
        expect((await editor.post(path, pin)).status).toBe(409);
        expect((await client.get(path)).body).toEqual([]);
        const detail = (await editor.get(`/api/mockups/${mockup.id}`)).body;
        expect(detail.activity).toMatchObject({ openThreads: 0, resolvedThreads: 0 });
        expect(detail.lastCommentId).toBeNull();
        const next = await client.post(path, newThread('Next', { anchor: PIN_ANCHOR }));
        expect(next.body.number).toBe(2);
    });

    it('requires a viewer identity and a valid anchor', async () => {
        const { t, base, viewer } = await createSharedMockup();
        const anonymous = await t.client().post(`${base}/threads`, newThread('Hi'));
        expect(anonymous).toMatchObject({ status: 401, body: { error: 'viewer_required' } });

        const alice = await viewer('Alice');
        const invalid = await alice.client.post(`${base}/threads`, {
            id: crypto.randomUUID(),
            kind: 'pin',
            anchor: { ...PIN_ANCHOR, offset: { x: 2, y: 0 } },
            comment: { id: crypto.randomUUID(), body: 'Hi' },
        });
        expect(invalid).toMatchObject({ status: 400, body: { error: 'invalid_request' } });
    });

    it('numbers pins in order and never reuses the number of a deleted one', async () => {
        const { base, viewer } = await createSharedMockup();
        const alice = await viewer('Alice');
        const pin = () =>
            alice.client.post(`${base}/threads`, newThread('Here', { anchor: PIN_ANCHOR }));

        const first = await pin();
        const second = await pin();
        await alice.client.delete(`${base}/comments/${second.body.comments[0].id}`);
        const third = await pin();

        expect([first.body.number, third.body.number]).toEqual([1, 3]);
        const listed = await alice.client.get(`${base}/threads`);
        expect(listed.body.map((t: { number: number }) => t.number)).toEqual([1, 3]);
    });

    it('lets only editors change thread status manually', async () => {
        const { editor, base, viewer } = await createSharedMockup();
        const alice = await viewer('Alice');
        const id = crypto.randomUUID();
        await alice.client.post(`${base}/threads`, newThread('Hi', { id }));

        const byViewer = await alice.client.patch(`${base}/threads/${id}`, { status: 'resolved' });
        expect(byViewer.status).toBe(403);

        const resolved = await editor.patch(`${base}/threads/${id}`, { status: 'resolved' });
        expect(resolved.body).toMatchObject({ status: 'resolved', resolvedAt: expect.any(String) });
        expect((await alice.client.patch(`${base}/threads/${id}`, { status: 'open' })).status).toBe(
            403,
        );
        const reopened = await editor.patch(`${base}/threads/${id}`, { status: 'open' });
        expect(reopened.body).toMatchObject({ status: 'open', resolvedAt: null });
    });
});

describe('comments', () => {
    async function threadWithReply() {
        const ctx = await createSharedMockup();
        const alice = await ctx.viewer('Alice');
        const bob = await ctx.viewer('Bob');
        const threadId = crypto.randomUUID();
        const thread = await alice.client.post(
            `${ctx.base}/threads`,
            newThread('Hi', { id: threadId }),
        );
        const replyId = crypto.randomUUID();
        await bob.client.post(`${ctx.base}/threads/${threadId}/comments`, {
            id: replyId,
            body: 'Agreed',
        });
        return { ...ctx, alice, bob, threadId, firstId: thread.body.comments[0].id, replyId };
    }

    it('adds replies from viewers and editors', async () => {
        const { editor, base, bob, threadId, replyId } = await threadWithReply();
        const res = await editor.post(`${base}/threads/${threadId}/comments`, {
            id: crypto.randomUUID(),
            body: 'Fixing it',
        });
        expect(res.status).toBe(201);
        expect(res.body.comments.map((c: { body: string }) => c.body)).toEqual([
            'Hi',
            'Agreed',
            'Fixing it',
        ]);
        expect(res.body.comments[1]).toMatchObject({ id: replyId, author: bob.viewer });
        expect(res.body.comments[2].author).toEqual({
            kind: 'editor',
            id: expect.any(String),
            displayName: 'Eddie',
        });
    });

    it('publishes the new viewer reply and the reopened thread together, only once', async () => {
        const { t, editor, base, alice, bob, threadId } = await threadWithReply();
        const path = `${base}/threads/${threadId}`;
        const resolved = await editor.patch(path, { status: 'resolved' });
        const reply = { id: crypto.randomUUID(), body: 'Still too small' };
        const { reader, next } = await openStream(t, `${base}/events`, alice.key);
        try {
            await next(); // presence
            const posted = await bob.client.post(`${path}/comments`, reply);
            expect(posted.status).toBe(201);
            expect(posted.body).toEqual({
                ...resolved.body,
                status: 'open',
                resolvedAt: null,
                comments: [
                    ...resolved.body.comments,
                    {
                        ...reply,
                        threadId,
                        author: bob.viewer,
                        createdAt: expect.any(String),
                        editedAt: null,
                        deleted: false,
                    },
                ],
            });
            expect(findThread(t.db, threadId)).toMatchObject({
                resolvedBy: null,
                resolvedAt: null,
            });
            expect(await next()).toEqual({ type: 'thread', thread: posted.body });

            const closed = await editor.patch(path, { status: 'resolved' });
            expect(await next()).toEqual({ type: 'thread', thread: closed.body });
            // A retry after a lost response must respect the later resolution.
            const retry = await bob.client.post(`${path}/comments`, reply);
            expect(retry.status).toBe(200);
            expect(retry.body).toEqual(closed.body);
            expect((await alice.client.get(`${base}/threads`)).body).toEqual([closed.body]);
            // The next event is the editor's manual reopening.
            const reopened = await editor.patch(path, { status: 'open' });
            expect(await next()).toEqual({ type: 'thread', thread: reopened.body });
        } finally {
            await reader.cancel();
        }
    });

    it('keeps the original resolution through editor replies and viewer edits', async () => {
        const { editor, base, bob, threadId, replyId } = await threadWithReply();
        const path = `${base}/threads/${threadId}`;
        const resolved = await editor.patch(path, { status: 'resolved' });
        const resolution = { status: 'resolved', resolvedAt: resolved.body.resolvedAt };
        const note = { id: crypto.randomUUID(), body: 'Fixed in the next version' };
        const posted = await editor.post(`${path}/comments`, note);
        expect(posted.status).toBe(201);
        expect(posted.body).toMatchObject(resolution);
        expect(posted.body.comments.at(-1)).toMatchObject(note);
        const edited = await bob.client.patch(`${base}/comments/${replyId}`, { body: 'Agreed!' });
        expect(edited.body).toMatchObject(resolution);
        expect(edited.body.comments[1].body).toBe('Agreed!');
    });

    it('lets authors edit their own comments only', async () => {
        const { editor, base, alice, bob, replyId } = await threadWithReply();
        expect(
            (await alice.client.patch(`${base}/comments/${replyId}`, { body: 'Nope' })).status,
        ).toBe(403);
        expect((await editor.patch(`${base}/comments/${replyId}`, { body: 'Nope' })).status).toBe(
            403,
        );
        const edited = await bob.client.patch(`${base}/comments/${replyId}`, { body: 'Agreed!' });
        expect(edited.body.comments[1]).toMatchObject({
            body: 'Agreed!',
            editedAt: expect.any(String),
        });
    });

    it('blanks deleted comments and drops threads left empty', async () => {
        const { t, editor, base, alice, bob, threadId, firstId, replyId } = await threadWithReply();
        expect((await alice.client.delete(`${base}/comments/${replyId}`)).status).toBe(403);
        expect((await bob.client.delete(`${base}/comments/${replyId}`)).status).toBe(204);
        expect((await bob.client.delete(`${base}/comments/${replyId}`)).status).toBe(404);

        const [thread] = (await t.client().get(`${base}/threads`)).body;
        expect(thread.comments[1]).toMatchObject({ id: replyId, body: '', deleted: true });

        // Editors moderate any comment; the thread goes once nothing visible is left.
        expect((await editor.delete(`${base}/comments/${firstId}`)).status).toBe(204);
        expect((await t.client().get(`${base}/threads`)).body).toEqual([]);
        expect(
            (
                await alice.client.post(`${base}/threads/${threadId}/comments`, {
                    id: crypto.randomUUID(),
                    body: 'Hello?',
                })
            ).status,
        ).toBe(404);
    });

    it('keeps a comment deleted while an edit of it was being received blank', async () => {
        const { t, editor, base, bob, replyId } = await threadWithReply();
        await Promise.all([
            bob.client.patch(`${base}/comments/${replyId}`, { body: 'Agreed!' }),
            editor.delete(`${base}/comments/${replyId}`),
        ]);
        const [thread] = (await t.client().get(`${base}/threads`)).body;
        expect(thread.comments[1]).toMatchObject({ id: replyId, body: '', deleted: true });
    });

    it('keeps archived mockups readable but closed to everyone, editors included', async () => {
        const { editor, mockup, base, alice, threadId } = await threadWithReply();
        const resolved = await editor.patch(`${base}/threads/${threadId}`, { status: 'resolved' });
        await editor.patch(`/api/mockups/${mockup.id}`, { archived: true });
        const reply = { id: crypto.randomUUID(), body: 'Late' };
        for (const client of [alice.client, editor]) {
            expect(await client.post(`${base}/threads/${threadId}/comments`, reply)).toMatchObject({
                status: 403,
                body: { error: 'archived' },
            });
        }
        const threads = await alice.client.get(`${base}/threads`);
        expect(threads.body).toEqual([resolved.body]);

        await editor.patch(`/api/mockups/${mockup.id}`, { archived: false });
        const posted = await alice.client.post(`${base}/threads/${threadId}/comments`, reply);
        expect(posted).toMatchObject({ status: 201, body: { status: 'open', resolvedAt: null } });
    });
});

describe('reviewers', () => {
    it('lists reviewers by their last activity, which opening the link does not change', async () => {
        const { editor, mockup, base, viewer } = await createSharedMockup();
        const alice = await viewer('Alice');
        const bob = await viewer('Bob');
        const carol = await viewer('Carol');
        const thread = await alice.client.post(`${base}/threads`, newThread('First'));
        await later();
        const reply = await bob.client.post(`${base}/threads/${thread.body.id}/comments`, {
            id: crypto.randomUUID(),
            body: 'Agreed',
        });
        const reviewers = async () =>
            (await editor.get(`/api/mockups/${mockup.id}/reviewers`)).body;
        const alicesRow = (lastActivityAt: string) => ({
            viewer: alice.viewer,
            threads: { open: 1, resolved: 0 },
            lastActivityAt,
        });
        const bobsRow = {
            viewer: bob.viewer,
            threads: { open: 0, resolved: 0 },
            lastActivityAt: reply.body.comments[1].createdAt,
        };
        const carolsRow = {
            viewer: carol.viewer,
            threads: { open: 0, resolved: 0 },
            lastActivityAt: null,
        };
        const expected = [bobsRow, alicesRow(thread.body.comments[0].createdAt), carolsRow];
        expect(await reviewers()).toEqual(expected);

        // Reading the mockup and its threads is not activity.
        await alice.client.get(base);
        await alice.client.get(`${base}/threads`);
        await carol.client.get(base);
        expect(await reviewers()).toEqual(expected);

        // Editing is.
        await later();
        const edited = await alice.client.patch(`${base}/comments/${thread.body.comments[0].id}`, {
            body: 'First, edited',
        });
        expect(await reviewers()).toEqual([
            alicesRow(edited.body.comments[0].editedAt),
            bobsRow,
            carolsRow,
        ]);
    });
});

describe('versions', () => {
    it('starts a new version without threads, keeping the viewers', async () => {
        const { editor, mockup, base, viewer, uploadVersion } = await createSharedMockup();
        const alice = await viewer('Alice');
        const bob = await viewer('Bob');
        await alice.client.post(`${base}/threads`, newThread('Bigger', { anchor: PIN_ANCHOR }));
        await bob.client.post(`${base}/threads`, newThread('Looks good'));

        await uploadVersion();
        expect((await alice.client.get(base)).body).toMatchObject({
            version: 2,
            me: alice.viewer,
        });
        expect((await alice.client.get(`${base}/threads`)).body).toEqual([]);
        const created = await alice.client.post(
            `${base}/threads`,
            newThread('Better', { anchor: PIN_ANCHOR }),
        );
        // Pins are numbered per version.
        expect(created.body).toMatchObject({ number: 1, author: alice.viewer });
        // Reviewers of earlier versions stay listed, without feedback on this one yet.
        const reviewers = (await editor.get(`/api/mockups/${mockup.id}/reviewers`)).body;
        expect(reviewers).toHaveLength(2);
        expect(reviewers).toEqual(
            expect.arrayContaining([
                {
                    viewer: alice.viewer,
                    threads: { open: 1, resolved: 0 },
                    lastActivityAt: expect.any(String),
                },
                {
                    viewer: bob.viewer,
                    threads: { open: 0, resolved: 0 },
                    // Nothing on this version yet.
                    lastActivityAt: null,
                },
            ]),
        );
    });

    it('refuses changes to an older version, but keeps its threads readable', async () => {
        const { t, base, viewer, uploadVersion } = await createSharedMockup();
        const alice = await viewer('Alice');
        alice.client.header('x-loupe-version', '1');
        const first = await alice.client.post(`${base}/threads`, newThread('On the first file'));

        await uploadVersion();
        expect(
            await alice.client.post(`${base}/threads`, newThread('Still on the first file')),
        ).toMatchObject({
            status: 409,
            body: {
                error: 'version_changed',
                message: 'A new version of this mockup is available. Reload to see it.',
            },
        });
        const stream = await t.app.request(`${base}/events`, {
            headers: { 'x-loupe-viewer': alice.key, 'x-loupe-version': '1' },
        });
        expect(stream.status).toBe(409);
        expect((await alice.client.get(`${base}/threads`)).body).toEqual([first.body]);

        alice.client.header('x-loupe-version', '2');
        expect((await alice.client.get(`${base}/threads`)).body).toEqual([]);
        alice.client.header('x-loupe-version', '7');
        expect((await alice.client.get(`${base}/threads`)).status).toBe(404);
        for (const invalid of ['latest', '0', '01', '9007199254740992']) {
            alice.client.header('x-loupe-version', invalid);
            expect(await alice.client.get(`${base}/threads`)).toMatchObject({
                status: 400,
                body: { error: 'invalid_request', message: 'Invalid x-loupe-version header.' },
            });
        }
    });
});

describe('rate limits', () => {
    it('limits how fast a viewer can change things, but not editors', async () => {
        const { editor, base, viewer } = await createSharedMockup();
        const alice = await viewer('Alice');
        const comment = () => newThread('Spam');

        for (let i = 0; i < 30; i++) {
            expect((await alice.client.post(`${base}/threads`, comment())).status).toBe(201);
        }
        expect(await alice.client.post(`${base}/threads`, comment())).toMatchObject({
            status: 429,
            body: { error: 'too_many_requests' },
        });
        for (let i = 0; i < 31; i++) {
            expect((await editor.post(`${base}/threads`, comment())).status).toBe(201);
        }
    });
});
