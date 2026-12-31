import { z } from 'zod';
import { pinAnchorSchema } from '../anchor.ts';
import { versionNumberSchema } from './versions.ts';

/** Header carrying the secret viewer key stored by the browser (docs/SPEC.md §4.3). */
export const VIEWER_KEY_HEADER = 'x-loupe-viewer';

/**
 * Header carrying the number of the version a review space shows. Requests about another
 * version than the current one are refused with `version_changed` (docs/SPEC.md §5.3).
 */
export const VERSION_HEADER = 'x-loupe-version';

/** Size of the viewer color palette; viewers get colors in order of arrival. */
export const VIEWER_COLORS = 12;

export const DISPLAY_NAME_MAX_LENGTH = 60;
export const COMMENT_MAX_LENGTH = 5000;

const displayNameSchema = z
    .string()
    .trim()
    .max(DISPLAY_NAME_MAX_LENGTH, `At most ${DISPLAY_NAME_MAX_LENGTH} characters`);

const bodySchema = z
    .string()
    .trim()
    .min(1, 'Required')
    .max(COMMENT_MAX_LENGTH, `At most ${COMMENT_MAX_LENGTH} characters`);

export const registerViewerRequestSchema = z.object({
    /** Empty for a generated name such as "Anonymous Fox". */
    displayName: displayNameSchema.default(''),
});

export const renameViewerRequestSchema = z.object({
    displayName: displayNameSchema.min(1, 'Required'),
});

// Clients generate thread and comment ids, so optimistic updates, retries and real-time events
// all refer to the same id.
export const createCommentRequestSchema = z.object({ id: z.uuid(), body: bodySchema });

// A pin reserves its thread id when placed. General comments reserve one at submission.
export const pinTargetSchema = z.object({
    kind: z.literal('pin'),
    id: z.uuid(),
    anchor: pinAnchorSchema,
});
const generalTargetSchema = z.object({ kind: z.literal('general') });
export const THREAD_KINDS = [
    pinTargetSchema.shape.kind.value,
    generalTargetSchema.shape.kind.value,
] as const;
export const threadTargetSchema = z.discriminatedUnion('kind', [
    generalTargetSchema,
    pinTargetSchema,
]);
export type ThreadTarget = z.infer<typeof threadTargetSchema>;

/** A thread comes with its first comment. */
export const createThreadRequestSchema = z.discriminatedUnion('kind', [
    pinTargetSchema.extend({ comment: createCommentRequestSchema }),
    generalTargetSchema.extend({ id: z.uuid(), comment: createCommentRequestSchema }),
]);

export const updateCommentRequestSchema = z.object({ body: bodySchema });

export const THREAD_STATUSES = ['open', 'resolved'] as const;
const threadStatus = z.enum(THREAD_STATUSES);
export const updateThreadRequestSchema = z.object({ status: threadStatus });

const author = z.object({ id: z.string(), displayName: z.string().min(1) });
export const viewerSchema = author.extend({
    kind: z.literal('viewer'),
    id: z.string().min(1),
    colorIndex: z.int().nonnegative().lt(VIEWER_COLORS),
});

/** Who wrote something, or who is present. Editors have no color. */
export const authorSchema = z.discriminatedUnion('kind', [
    viewerSchema,
    author.extend({ kind: z.literal('editor') }),
]);
export type Author = z.infer<typeof authorSchema>;

/** Whether two authors are the same person. */
export function sameAuthor(a: Author, b: Author) {
    return a.kind === b.kind && a.id === b.id;
}

/** Tells authors apart, e.g. as a list key. */
export const authorKey = (author: Author) => `${author.kind}:${author.id}`;

const commentSchema = z.object({
    id: z.string().min(1),
    threadId: z.string().min(1),
    author: authorSchema,
    /** Empty once deleted. */
    body: z.string(),
    createdAt: z.iso.datetime(),
    editedAt: z.iso.datetime().nullable(),
    deleted: z.boolean(),
});
export type Comment = z.infer<typeof commentSchema>;

export const threadSchema = z
    .object({
        id: z.string().min(1),
        kind: z.enum(THREAD_KINDS),
        /** Pins only: their number on this version, kept when other pins are deleted. */
        number: z.int().positive().nullable(),
        anchor: pinAnchorSchema.nullable(),
        status: threadStatus,
        resolvedAt: z.iso.datetime().nullable(),
        author: authorSchema,
        createdAt: z.iso.datetime(),
        comments: commentSchema.array().min(1),
    })
    .refine((thread) => thread.comments.every((comment) => comment.threadId === thread.id));
export type Thread = z.infer<typeof threadSchema>;
export const threadsSchema = threadSchema.array();

/** Only a new reply from a viewer reopens a resolved thread. */
export function replyReopensThread(status: Thread['status'], author: Author['kind']) {
    return status === 'resolved' && author === 'viewer';
}

// For reviews accepting replies, the editor's counts and the live panel use this same rule.
export const AWAITING_REPLY = { status: 'open', lastAuthor: 'viewer' } as const satisfies {
    status: Thread['status'];
    lastAuthor: Author['kind'];
};

export function awaitsReply(thread: Thread) {
    const latest = thread.comments.findLast((c) => !c.deleted);
    return (
        thread.status === AWAITING_REPLY.status && latest?.author.kind === AWAITING_REPLY.lastAuthor
    );
}

export const registeredViewerSchema = z.object({ key: z.string().min(1), viewer: viewerSchema });
export type RegisteredViewer = z.infer<typeof registeredViewerSchema>;

/** A viewer of a mockup as listed to its editors. */
const reviewerSummarySchema = z.object({
    viewer: viewerSchema,
    threads: z.object({ open: z.int().nonnegative(), resolved: z.int().nonnegative() }),
    /** Last comment or edit on this version. Opening the link alone is not recorded. */
    lastActivityAt: z.iso.datetime().nullable(),
});
export type ReviewerSummary = z.infer<typeof reviewerSummarySchema>;
export const reviewerSummariesSchema = reviewerSummarySchema.array();

/** Payload of each message on the share-link event stream. */
export const shareEventSchema = z.discriminatedUnion('type', [
    z.object({ type: z.literal('thread'), thread: threadSchema }),
    z.object({ type: z.literal('thread-deleted'), id: z.string().min(1) }),
    z.object({ type: z.literal('presence'), participants: authorSchema.array() }),
    z.object({ type: z.literal('viewer'), viewer: viewerSchema }),
    z.object({ type: z.literal('archived'), archived: z.boolean() }),
    z.object({ type: z.literal('version-deleted'), number: versionNumberSchema }),
]);
export type ShareEvent = z.infer<typeof shareEventSchema>;
