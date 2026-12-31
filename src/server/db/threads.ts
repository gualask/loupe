import { and, count, desc, eq, inArray, isNull, max, type SQL, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { AWAITING_REPLY } from '../../shared/api/reviews.ts';
import type { Db } from './client.ts';
import {
    comments,
    deletedThreads,
    mockups,
    mockupVersions,
    threads,
    users,
    viewers,
} from './schema.ts';

type ThreadRow = typeof threads.$inferSelect;
type CommentRow = typeof comments.$inferSelect;
type ViewerRow = typeof viewers.$inferSelect;
type UserRef = { id: string; displayName: string };

/** A thread or comment with whichever of its two possible authors is set. */
export type Authored<T> = { row: T; viewer: ViewerRow | null; user: UserRef | null };
export type ThreadWithComments = Authored<ThreadRow> & { comments: Authored<CommentRow>[] };

const userRef = { id: users.id, displayName: users.displayName };
// Insertion order: timestamps can tie within a millisecond, rowids cannot.
const byInsertion = (table: typeof threads | typeof comments | typeof latestComment) =>
    sql`${table}.rowid`;

/** The last visible comment on a version, including replies posted within the same millisecond. */
export function lastCommentId(db: Pick<Db, 'select'>, versionId: string) {
    const last = db
        .select({ id: comments.id })
        .from(threads)
        .innerJoin(comments, eq(comments.threadId, threads.id))
        .where(and(eq(threads.versionId, versionId), isNull(comments.deletedAt)))
        .orderBy(desc(byInsertion(comments)))
        .limit(1)
        .get();
    return last?.id ?? null;
}

// Aliased, so the subqueries below cannot be confused with tables the outer query joins. In a
// sql template an alias renders as its name alone: `from` names the table before it.
const latestComment = alias(comments, 'latest_comment');
const awaitingAuthorId =
    AWAITING_REPLY.lastAuthor === 'viewer'
        ? latestComment.authorViewerId
        : latestComment.authorUserId;
const awaitedVersion = alias(mockupVersions, 'awaited_version');
const awaitedMockup = alias(mockups, 'awaited_mockup');

/**
 * Whether a thread waits for an editor: it is open, on a mockup not archived (which accepts no
 * replies), and its latest visible comment is a reviewer's, a new thread or a reply to an editor.
 * Reads the `threads` row of the outer query; the web app marks the same threads (`awaitsReply`
 * in shared/api/reviews.ts).
 */
export const awaitsReplySql = sql`(${threads.status} = ${AWAITING_REPLY.status}
    and not exists (
        select 1 from ${mockupVersions} ${awaitedVersion}
        inner join ${mockups} ${awaitedMockup} on ${awaitedMockup.id} = ${awaitedVersion.mockupId}
        where ${awaitedVersion.id} = ${threads.versionId} and ${awaitedMockup.archivedAt} is not null
    )
    and (
        select ${awaitingAuthorId} is not null from ${comments} ${latestComment}
        where ${latestComment.threadId} = ${threads.id} and ${latestComment.deletedAt} is null
        order by ${desc(byInsertion(latestComment))} limit 1
    ))`;

function loadThreads(db: Db, where: SQL | undefined): ThreadWithComments[] {
    const rows = db
        .select({ row: threads, viewer: viewers, user: userRef })
        .from(threads)
        .leftJoin(viewers, eq(viewers.id, threads.authorViewerId))
        .leftJoin(users, eq(users.id, threads.authorUserId))
        .where(where)
        .orderBy(byInsertion(threads))
        .all();
    if (!rows.length) return [];
    const commentRows = db
        .select({ row: comments, viewer: viewers, user: userRef })
        .from(comments)
        .leftJoin(viewers, eq(viewers.id, comments.authorViewerId))
        .leftJoin(users, eq(users.id, comments.authorUserId))
        .where(
            inArray(
                comments.threadId,
                rows.map((r) => r.row.id),
            ),
        )
        .orderBy(byInsertion(comments))
        .all();
    const byThread = Map.groupBy(commentRows, (c) => c.row.threadId);
    return rows.map((r) => ({ ...r, comments: byThread.get(r.row.id) ?? [] }));
}

export function listThreads(db: Db, versionId: string) {
    return loadThreads(db, eq(threads.versionId, versionId));
}

export function findThreadWithComments(db: Db, id: string) {
    return loadThreads(db, eq(threads.id, id))[0];
}

export function findThread(db: Db, id: string) {
    return db.select().from(threads).where(eq(threads.id, id)).get();
}

// The same identity is checked on a retry and kept when a thread is deleted.
function threadCreation(db: Pick<Db, 'select'>, id: string) {
    return db
        .select({
            id: threads.id,
            versionId: threads.versionId,
            firstCommentId: comments.id,
            authorViewerId: threads.authorViewerId,
            authorUserId: threads.authorUserId,
        })
        .from(threads)
        .innerJoin(comments, eq(comments.threadId, threads.id))
        .where(eq(threads.id, id))
        .orderBy(byInsertion(comments))
        .limit(1);
}

export function findThreadCreation(db: Db, id: string) {
    const current = threadCreation(db, id).get();
    if (current) return { ...current, deleted: false };
    const deleted = db.select().from(deletedThreads).where(eq(deletedThreads.id, id)).get();
    if (deleted) return { ...deleted, deleted: true };
}

/** Remember the original creation before deleting its comments in the same transaction. */
export function deleteEmptyThread(tx: Pick<Db, 'select' | 'insert' | 'delete'>, id: string) {
    tx.insert(deletedThreads).select(threadCreation(tx, id)).run();
    tx.delete(threads).where(eq(threads.id, id)).run();
}

type AuthorIds = { authorViewerId: string | null; authorUserId: string | null };

/** Creates a thread together with its first comment; a pin gets the next number. */
export function insertThread(
    db: Db,
    thread: Pick<ThreadRow, 'id' | 'versionId' | 'kind' | 'anchor'>,
    comment: { id: string; body: string },
    author: AuthorIds,
) {
    db.transaction((tx) => {
        const number =
            thread.kind === 'pin'
                ? tx
                      .update(mockupVersions)
                      .set({ pinCount: sql`${mockupVersions.pinCount} + 1` })
                      .where(eq(mockupVersions.id, thread.versionId))
                      .returning({ n: mockupVersions.pinCount })
                      .get()?.n
                : undefined;
        tx.insert(threads)
            .values({ ...thread, number, ...author })
            .run();
        tx.insert(comments)
            .values({ ...comment, threadId: thread.id, ...author })
            .run();
    });
}

/** Record the editor who resolved the thread, or clear the resolution when it reopens. */
export function setThreadResolution(db: Db, id: string, resolvedBy: string | null) {
    db.update(threads)
        .set({
            status: resolvedBy === null ? 'open' : 'resolved',
            resolvedBy,
            resolvedAt: resolvedBy === null ? null : new Date(),
        })
        .where(eq(threads.id, id))
        .run();
}

/** Open and resolved thread counts per viewer on a version. */
export function countThreadsByViewer(db: Db, versionId: string) {
    return db
        .select({ viewerId: threads.authorViewerId, status: threads.status, n: count() })
        .from(threads)
        .where(eq(threads.versionId, versionId))
        .groupBy(threads.authorViewerId, threads.status)
        .all();
}

/** When each viewer last wrote or edited a comment on a version, including replies. */
export function lastCommentsByViewer(db: Db, versionId: string) {
    return db
        .select({
            viewerId: comments.authorViewerId,
            written: max(comments.createdAt),
            edited: max(comments.editedAt),
        })
        .from(comments)
        .innerJoin(threads, eq(threads.id, comments.threadId))
        .where(eq(threads.versionId, versionId))
        .groupBy(comments.authorViewerId)
        .all();
}

/**
 * Thread counts, those waiting for an editor among them, and the latest comment time of the
 * given versions, looked up per version.
 */
export function threadActivity(db: Db, versionIds: string[]) {
    const counts = db
        .select({ versionId: threads.versionId, status: threads.status, n: count() })
        .from(threads)
        .where(inArray(threads.versionId, versionIds))
        .groupBy(threads.versionId, threads.status)
        .all();
    const awaiting = db
        .select({ versionId: threads.versionId, n: count() })
        .from(threads)
        .where(and(inArray(threads.versionId, versionIds), awaitsReplySql))
        .groupBy(threads.versionId)
        .all();
    const latest = db
        .select({ versionId: threads.versionId, at: max(comments.createdAt) })
        .from(comments)
        .innerJoin(threads, eq(threads.id, comments.threadId))
        .where(inArray(threads.versionId, versionIds))
        .groupBy(threads.versionId)
        .all();
    return (versionId: string) => {
        const countOf = (status: ThreadRow['status']) =>
            counts.find((c) => c.versionId === versionId && c.status === status)?.n ?? 0;
        return {
            openThreads: countOf('open'),
            resolvedThreads: countOf('resolved'),
            awaitingThreads: awaiting.find((a) => a.versionId === versionId)?.n ?? 0,
            lastActivityAt: latest.find((l) => l.versionId === versionId)?.at ?? null,
        };
    };
}
