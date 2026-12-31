import type { ReadonlySignal, Signal } from '@preact/signals';
import type { SharedMockup } from '../../../shared/api/projects.ts';
import {
    type Comment,
    replyReopensThread,
    type Thread,
    type ThreadTarget,
    threadSchema,
} from '../../../shared/api/reviews.ts';
import { ApiError, api } from '../../lib/api.ts';
import { randomUUID } from '../../lib/uuid.ts';
import type { DraftBoxes } from '../drafts/drafts.ts';
import type { createChangeQueue } from './changes.ts';

function sortByCreation<T extends { createdAt: string }>(items: T[]) {
    return items.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
}

const visible = (thread: Thread) => thread.comments.some((c) => !c.deleted);

// A valid thread can still be a stale snapshot missing the comment we just sent.
function confirming({ threadId, id }: Comment) {
    return threadSchema.refine(
        (thread) => thread.id === threadId && thread.comments.some((c) => c.id === id),
    );
}

function newThread(input: ThreadTarget, comment: Comment): Thread {
    return {
        id: comment.threadId,
        kind: input.kind,
        // Numbered by the server.
        number: null,
        anchor: input.kind === 'pin' ? input.anchor : null,
        status: 'open',
        resolvedAt: null,
        author: comment.author,
        createdAt: comment.createdAt,
        comments: [comment],
    };
}

/** Apply edits immediately and accept a save only while its optimistic copy is still current. */
export function createThreadActions({
    base,
    headers,
    shared,
    threads,
    drafts,
    join,
    mayWrite,
    perform,
}: {
    base: string;
    headers: () => Record<string, string>;
    shared: ReadonlySignal<SharedMockup>;
    threads: Signal<Thread[]>;
    drafts: DraftBoxes;
    join: () => Promise<boolean>;
    mayWrite: ReadonlySignal<boolean>;
    perform: ReturnType<typeof createChangeQueue>['perform'];
}) {
    function upsert(thread: Thread) {
        const others = threads.value.filter((t) => t.id !== thread.id);
        threads.value = sortByCreation(visible(thread) ? [...others, thread] : others);
        return thread;
    }

    function dropThread(id: string) {
        threads.value = threads.value.filter((thread) => thread.id !== id);
    }

    function patchThread(id: string, change: (thread: Thread) => Thread) {
        const thread = threads.value.find((t) => t.id === id);
        if (thread) return upsert(change(thread));
    }

    function newComment(threadId: string, body: string, id: string): Comment {
        const author = shared.value.me;
        if (!author) throw new Error('commenting requires an identity');
        return {
            id,
            threadId,
            author,
            body,
            createdAt: new Date().toISOString(),
            editedAt: null,
            deleted: false,
        };
    }

    /** A successful save still clears the draft even if its response is already out of date. */
    async function saveThread(
        optimistic: Thread | undefined,
        send: () => Promise<Thread | 'deleted'>,
        draft?: ReturnType<DraftBoxes['send']>,
    ) {
        const result = await perform(send, (outcome) => {
            if (!draft) return;
            if (
                outcome.kind === 'rejected' &&
                outcome.retried &&
                outcome.error.code === 'version_changed'
            ) {
                // The original request may have succeeded before the new version went live.
                draft.defer();
                return;
            }
            draft.settle(outcome.kind === 'saved');
        });
        if (result.kind === 'rejected') return false;
        // A live update or local edit supersedes the pending copy.
        if (result.value !== 'deleted' && optimistic && threads.value.includes(optimistic)) {
            upsert(result.value);
        }
        return true;
    }

    async function postThread(input: ThreadTarget, comment: Comment) {
        const { threadId, id, body } = comment;
        try {
            return await api.post(
                `${base}/threads`,
                confirming(comment),
                { ...input, id: threadId, comment: { id, body } },
                headers(),
            );
        } catch (error) {
            if (
                !(
                    error instanceof ApiError &&
                    error.status === 410 &&
                    error.code === 'thread_deleted'
                )
            )
                throw error;
            // The creation succeeded, but this tab missed the subsequent live deletion.
            dropThread(threadId);
            return 'deleted' as const;
        }
    }

    return {
        upsert,
        dropThread,
        createThread(input: ThreadTarget, body: string) {
            const id = input.kind === 'pin' ? input.id : randomUUID();
            const draft = drafts.send(shared.value.version, input, body);
            const comment = newComment(id, body, draft.id);
            const optimistic = upsert(newThread(input, comment));
            return saveThread(optimistic, () => postThread(input, comment), draft);
        },

        async reply(threadId: string, body: string) {
            const draft = drafts.send(shared.value.version, { kind: 'reply', threadId }, body);
            // A first reply can still be waiting for registration in another tab.
            if (!mayWrite.value || (!shared.value.me && !(await join()))) {
                draft.settle(false);
                return false;
            }
            const comment = newComment(threadId, body, draft.id);
            const optimistic = patchThread(threadId, (t) => ({
                ...t,
                ...(replyReopensThread(t.status, comment.author.kind)
                    ? { status: 'open', resolvedAt: null }
                    : {}),
                comments: [...t.comments, comment],
            }));
            return saveThread(
                optimistic,
                () =>
                    api.post(
                        `${base}/threads/${threadId}/comments`,
                        confirming(comment),
                        { id: comment.id, body },
                        headers(),
                    ),
                draft,
            );
        },

        edit(comment: Comment, body: string) {
            const editedAt = new Date().toISOString();
            const optimistic = patchThread(comment.threadId, (t) => ({
                ...t,
                comments: t.comments.map((c) =>
                    c.id === comment.id ? { ...c, body, editedAt } : c,
                ),
            }));
            return saveThread(optimistic, () =>
                api.patch(
                    `${base}/comments/${comment.id}`,
                    confirming(comment),
                    { body },
                    headers(),
                ),
            );
        },

        remove(comment: Comment) {
            patchThread(comment.threadId, (t) => ({
                ...t,
                comments: t.comments.map((c) =>
                    c.id === comment.id ? { ...c, body: '', deleted: true } : c,
                ),
            }));
            void perform(() =>
                api.delete(`${base}/comments/${comment.id}`, headers()).catch((err) => {
                    // A retry after a lost response: the comment is already gone.
                    if (!(err instanceof ApiError && err.status === 404)) throw err;
                }),
            );
        },

        setStatus(threadId: string, status: Thread['status']) {
            const optimistic = patchThread(threadId, (t) => ({
                ...t,
                status,
                resolvedAt: status === 'resolved' ? new Date().toISOString() : null,
            }));
            void saveThread(optimistic, () =>
                api.patch(`${base}/threads/${threadId}`, threadSchema, { status }, headers()),
            );
        },
    };
}
