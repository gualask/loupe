import { Hono } from 'hono';
import {
    createCommentRequestSchema,
    createThreadRequestSchema,
    replyReopensThread,
    threadSchema,
    threadsSchema,
    updateCommentRequestSchema,
    updateThreadRequestSchema,
} from '../../shared/api/reviews.ts';
import { atomically } from '../db/client.ts';
import { deleteComment, findComment, insertComment, updateCommentBody } from '../db/comments.ts';
import { findVersion } from '../db/mockups.ts';
import {
    findThread,
    findThreadCreation,
    findThreadWithComments,
    insertThread,
    listThreads,
    setThreadResolution,
} from '../db/threads.ts';
import { apiError, defineHandler, idParam, notFound } from '../http.ts';
import {
    authorIds,
    isAuthor,
    type SharedMockupRow,
    sharedMockup,
    shownVersion,
} from '../review/context.ts';
import type { Hub } from '../review/hub.ts';
import { toThread } from '../review/present.ts';
import type { ShareAccess } from '../review/share-access.ts';
import type { AppDeps, AppEnv } from '../types.ts';

/** A retried creation reusing an id that belongs to something else. */
const conflict = () =>
    apiError(
        409,
        'conflict',
        'This conflicts with something that already exists. Reload and retry.',
    );

/** Threads and comments of a share link, mounted under /api/s. */
export function threadRoutes({ db, hub, access }: AppDeps & { hub: Hub; access: ShareAccess }) {
    const { writer } = access;
    const change = { param: idParam, response: threadSchema };

    function threadOf(row: SharedMockupRow, id: string) {
        const thread = findThread(db, id);
        if (!thread || thread.versionId !== row.version.id) throw notFound();
        return thread;
    }

    /** A comment of the link's current version, unless deleted. */
    function commentOf(row: SharedMockupRow, id: string) {
        const found = findComment(db, id);
        if (!found || found.versionId !== row.version.id || found.comment.deletedAt) {
            throw notFound();
        }
        return found;
    }

    function loadThread(id: string) {
        const found = findThreadWithComments(db, id);
        if (!found) throw notFound();
        return toThread(found);
    }

    /** Reusing either id for a different creation is a conflict, even after deletion. */
    function retriedThread(
        row: SharedMockupRow,
        actor: ReturnType<typeof writer>['actor'],
        id: string,
        commentId: string,
    ) {
        const original = findThreadCreation(db, id);
        if (!original) return;
        if (
            original.versionId !== row.version.id ||
            original.firstCommentId !== commentId ||
            !isAuthor(actor, original)
        ) {
            throw conflict();
        }
        if (original.deleted) {
            throw apiError(410, 'thread_deleted', 'This thread was saved and later deleted.');
        }
        return loadThread(id);
    }

    /** Broadcasts the current state of a thread and returns it. */
    function publishThread(row: SharedMockupRow, id: string) {
        const thread = loadThread(id);
        hub.publish(row.version.id, { type: 'thread', thread });
        return thread;
    }

    return new Hono<AppEnv>()
        .get(
            '/:token/threads',
            defineHandler({ response: threadsSchema })((c) => {
                const row = sharedMockup(db, c);
                // A review space left open on an older version keeps reading its threads.
                const shown = shownVersion(c, row);
                const version =
                    shown === row.version.number
                        ? row.version
                        : findVersion(db, row.mockup.id, shown);
                if (!version) throw notFound();
                return listThreads(db, version.id).map(toThread);
            }),
        )
        .post(
            '/:token/threads',
            defineHandler({ json: createThreadRequestSchema, response: threadSchema })(
                (c, { json: input }) => {
                    const { row, actor } = writer(c);
                    const previous = retriedThread(row, actor, input.id, input.comment.id);
                    if (previous) return previous;
                    if (findComment(db, input.comment.id)) throw conflict();
                    insertThread(
                        db,
                        {
                            id: input.id,
                            versionId: row.version.id,
                            kind: input.kind,
                            anchor: input.kind === 'pin' ? input.anchor : null,
                        },
                        input.comment,
                        authorIds(actor),
                    );
                    c.status(201);
                    return publishThread(row, input.id);
                },
            ),
        )
        .patch(
            '/:token/threads/:id',
            defineHandler({ ...change, json: updateThreadRequestSchema })(
                (c, { param, json: input }) => {
                    const { row, actor } = writer(c);
                    if (actor.kind !== 'editor') {
                        throw apiError(403, 'forbidden', 'Only editors resolve threads.');
                    }
                    const thread = threadOf(row, param.id);
                    if (input.status !== thread.status) {
                        setThreadResolution(
                            db,
                            thread.id,
                            input.status === 'resolved' ? actor.user.id : null,
                        );
                    }
                    return publishThread(row, thread.id);
                },
            ),
        )
        .post(
            '/:token/threads/:id/comments',
            defineHandler({ ...change, json: createCommentRequestSchema })(
                (c, { param, json: input }) => {
                    const { row, actor } = writer(c);
                    const thread = threadOf(row, param.id);
                    const existing = findComment(db, input.id);
                    if (existing) {
                        if (
                            existing.comment.threadId !== thread.id ||
                            !isAuthor(actor, existing.comment)
                        ) {
                            throw conflict();
                        }
                        return loadThread(thread.id);
                    }
                    // Only a new reply can reopen the thread. A retry may follow another resolution.
                    atomically(db, () => {
                        insertComment(db, { ...input, threadId: thread.id, ...authorIds(actor) });
                        if (replyReopensThread(thread.status, actor.kind)) {
                            setThreadResolution(db, thread.id, null);
                        }
                    });
                    c.status(201);
                    return publishThread(row, thread.id);
                },
            ),
        )
        .patch(
            '/:token/comments/:id',
            defineHandler({ ...change, json: updateCommentRequestSchema })(
                (c, { param, json: input }) => {
                    const { row, actor } = writer(c);
                    const found = commentOf(row, param.id);
                    if (!isAuthor(actor, found.comment)) {
                        throw apiError(403, 'forbidden', 'You can only edit your own comments.');
                    }
                    updateCommentBody(db, found.comment.id, input.body);
                    return publishThread(row, found.comment.threadId);
                },
            ),
        )
        .delete('/:token/comments/:id', (c) => {
            const { row, actor } = writer(c);
            const found = commentOf(row, c.req.param('id'));
            if (actor.kind !== 'editor' && !isAuthor(actor, found.comment)) {
                throw apiError(403, 'forbidden', 'You can only delete your own comments.');
            }
            const { threadId } = found.comment;
            if (deleteComment(db, found.comment.id, threadId)) {
                hub.publish(row.version.id, { type: 'thread-deleted', id: threadId });
            } else {
                publishThread(row, threadId);
            }
            return c.body(null, 204);
        });
}
