import { IconCheck, IconPencil, IconRotate, IconTrash, IconX } from '@tabler/icons-preact';
import { useMemo, useState } from 'preact/hooks';
import {
    type Comment,
    replyReopensThread,
    sameAuthor,
    type Thread,
} from '../../shared/api/reviews.ts';
import { AuthorName, Avatar } from '../components/Avatar.tsx';
import { confirmDialog } from '../lib/confirm.ts';
import { formatRelative } from '../lib/format.ts';
import { Badge } from '../ui/Badge.tsx';
import { Button } from '../ui/Button.tsx';
import { IconButton } from '../ui/IconButton.tsx';
import { ICON, TEXT } from '../ui/styles.ts';
import { Composer } from './Composer.tsx';
import { NewVersionNotice } from './NewVersionNotice.tsx';
import { PopoverHeader } from './Popover.tsx';
import type { ReviewSession } from './session/session.ts';

function CommentItem({ comment, session }: { comment: Comment; session: ReviewSession }) {
    // The text being edited, or null when not editing.
    const [editing, setEditing] = useState<string | null>(null);
    const me = session.me.value;
    const own = !!me && sameAuthor(me, comment.author);
    const canEdit = own && session.canWrite.value && !comment.deleted;
    const canDelete =
        !comment.deleted && session.canWrite.value && (own || session.shared.value.canModerate);

    async function deleteComment() {
        const confirmed = await confirmDialog({
            title: 'Delete this comment?',
            confirmLabel: 'Delete',
            danger: true,
        });
        if (confirmed && session.canWrite.value) session.remove(comment);
    }

    async function submitEdit(body: string) {
        setEditing(null);
        const saved = await session.edit(comment, body);
        if (!saved) setEditing((current) => current ?? body);
    }

    return (
        <li class="group flex gap-2.5">
            <Avatar author={comment.author} />
            <div class="min-w-0 flex-1">
                <div class="flex min-w-0 items-center gap-2 text-sm">
                    <AuthorName author={comment.author} />
                    <span class={`min-w-0 truncate ${TEXT.meta}`} title={comment.createdAt}>
                        {formatRelative(comment.createdAt)}
                    </span>
                    {comment.editedAt ? (
                        <span
                            class={`shrink-0 ${TEXT.meta} italic`}
                            title={`Edited ${formatRelative(comment.editedAt)}`}
                        >
                            Edited
                        </span>
                    ) : null}
                    {/* Revealed on hover; always shown on touch screens, which cannot hover. */}
                    <span class="ml-auto flex opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100">
                        {canEdit ? (
                            <IconButton label="Edit" onClick={() => setEditing(comment.body)}>
                                <IconPencil size={ICON.md} />
                            </IconButton>
                        ) : null}
                        {canDelete ? (
                            <IconButton label="Delete" onClick={() => void deleteComment()}>
                                <IconTrash size={ICON.md} />
                            </IconButton>
                        ) : null}
                    </span>
                </div>
                {editing !== null && !comment.deleted ? (
                    <div class="mt-1">
                        <Composer
                            placeholder="Edit comment"
                            initial={editing}
                            disabled={!canEdit}
                            submitLabel="Save"
                            onSubmit={submitEdit}
                            onCancel={() => setEditing(null)}
                        />
                    </div>
                ) : comment.deleted ? (
                    <p class="text-sm text-stone-500 italic">Comment deleted</p>
                ) : (
                    <p class="whitespace-pre-wrap break-words text-sm text-stone-900">
                        {comment.body}
                    </p>
                )}
            </div>
        </li>
    );
}

/** A thread with its comments, moderation actions and a reply box. */
export function ThreadView({
    thread,
    label,
    pinHidden,
    session,
    onClose,
}: {
    thread: Thread;
    label: string;
    /** The mockup hides the pin's element at this width, so the pin is not drawn. */
    pinHidden: boolean;
    session: ReviewSession;
    onClose: () => void;
}) {
    const { canModerate, me } = session.shared.value;
    const draft = useMemo(() => session.drafts.reply(thread.id), [session, thread.id]);
    // Not on archived or outdated versions, which accept no changes.
    const canResolve = canModerate && session.canWrite.value;
    const resolved = thread.status === 'resolved';
    // A guest joins as a viewer on their first reply.
    const reopens = replyReopensThread(thread.status, me?.kind ?? 'viewer');

    return (
        <div class="flex max-h-[min(32rem,70vh)] flex-col">
            <PopoverHeader
                title={
                    <>
                        <span class="font-semibold">{label}</span>
                        {resolved ? <Badge tone="good">Resolved</Badge> : null}
                    </>
                }
            >
                {/* Spelled out and set apart from Close, so the two are not mistaken. */}
                {canResolve ? (
                    <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => session.setStatus(thread.id, resolved ? 'open' : 'resolved')}
                    >
                        {resolved ? <IconRotate size={ICON.md} /> : <IconCheck size={ICON.md} />}
                        {resolved ? 'Reopen' : 'Resolve'}
                    </Button>
                ) : null}
                <IconButton label="Close" shortcut="Esc" onClick={onClose}>
                    <IconX size={ICON.md} />
                </IconButton>
            </PopoverHeader>
            {pinHidden ? (
                <p class={`border-stone-100 border-b px-3 py-2 ${TEXT.meta}`}>
                    The pinned element is hidden at this width.
                </p>
            ) : null}
            <ol class="flex flex-col gap-3 overflow-y-auto px-3 py-3">
                {thread.comments.map((comment) => (
                    <CommentItem key={comment.id} comment={comment} session={session} />
                ))}
            </ol>
            <footer class="border-stone-100 border-t px-3 py-2.5">
                {session.outdated.value ? (
                    <NewVersionNotice class={TEXT.meta} />
                ) : session.mayWrite.value ? (
                    <Composer
                        placeholder="Reply…"
                        hint={reopens ? 'Replying will reopen this thread.' : undefined}
                        draft={draft}
                        onSubmit={(body) => void session.reply(thread.id, body)}
                        onCancel={onClose}
                    />
                ) : (
                    <p class={TEXT.meta}>This mockup is archived.</p>
                )}
            </footer>
        </div>
    );
}
