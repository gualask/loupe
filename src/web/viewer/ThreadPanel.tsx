import { IconMessage, IconX } from '@tabler/icons-preact';
import { awaitsReply, sameAuthor, type Thread } from '../../shared/api/reviews.ts';
import { authorColor } from '../lib/colors.ts';
import { formatRelative, plural } from '../lib/format.ts';
import { Badge } from '../ui/Badge.tsx';
import { IconButton } from '../ui/IconButton.tsx';
import { LoadFailed, Spinner } from '../ui/LoadStatus.tsx';
import { Segmented } from '../ui/Segmented.tsx';
import { ICON, ROW_HOVER_CLASS, TEXT } from '../ui/styles.ts';
import type { ThreadFilter } from './filters.ts';
import type { LoadState } from './session/changes.ts';

const FILTERS: { value: ThreadFilter; label: string }[] = [
    { value: 'open', label: 'Open' },
    { value: 'mine', label: 'Mine' },
    { value: 'resolved', label: 'Resolved' },
    { value: 'all', label: 'All' },
];

function ThreadStatus({
    thread,
    replies,
    orphaned,
    awaiting,
}: {
    thread: Thread;
    replies: number;
    orphaned: boolean;
    awaiting: boolean;
}) {
    return (
        <span class={`mt-1 flex flex-wrap items-center gap-2 empty:hidden ${TEXT.meta}`}>
            {awaiting ? (
                <Badge tone="warning" title="The latest comment is a reviewer's">
                    Awaiting reply
                </Badge>
            ) : null}
            {replies > 0 ? <span>{plural(replies, 'reply', 'replies')}</span> : null}
            {thread.status === 'resolved' ? <Badge tone="good">Resolved</Badge> : null}
            {orphaned ? (
                <Badge tone="warning" title="Its element is no longer found">
                    Orphaned
                </Badge>
            ) : null}
        </span>
    );
}

function ThreadItem({
    thread,
    label,
    orphaned,
    markAwaiting,
    active,
    onSelect,
}: {
    thread: Thread;
    label: string;
    orphaned: boolean;
    markAwaiting: boolean;
    active: boolean;
    onSelect: () => void;
}) {
    const visible = thread.comments.filter((comment) => !comment.deleted);
    const first = visible[0];
    if (!first) return null;
    const replies = visible.length - 1;
    return (
        <li>
            <button
                type="button"
                onClick={onSelect}
                class={`flex w-full gap-3 px-4 py-3 text-left ${active ? 'bg-stone-100' : ROW_HOVER_CLASS}`}
            >
                <span
                    class={`grid size-6 shrink-0 place-items-center rounded-full text-xs ${TEXT.marker} ${thread.status === 'resolved' ? 'opacity-50' : ''}`}
                    style={{ background: authorColor(thread.author) }}
                >
                    {thread.kind === 'pin' ? label : <IconMessage size={ICON.sm} />}
                </span>
                <span class="min-w-0 flex-1">
                    <span class="flex items-baseline gap-2 text-sm">
                        <span class="truncate font-medium" title={first.author.displayName}>
                            {first.author.displayName}
                        </span>
                        <time class={`shrink-0 ${TEXT.meta}`} dateTime={first.createdAt}>
                            {formatRelative(first.createdAt)}
                        </time>
                    </span>
                    <span class={`line-clamp-2 ${TEXT.secondary}`}>{first.body}</span>
                    {!sameAuthor(first.author, thread.author) ? (
                        <span
                            class={`mt-1 block truncate ${TEXT.meta}`}
                            title={thread.author.displayName}
                        >
                            Started by {thread.author.displayName}
                        </span>
                    ) : null}
                    <ThreadStatus
                        thread={thread}
                        replies={replies}
                        orphaned={orphaned}
                        awaiting={markAwaiting && awaitsReply(thread)}
                    />
                </span>
            </button>
        </li>
    );
}

/** Side panel listing the threads that match the current filter. */
export function ThreadPanel({
    threads,
    loadState,
    onRetry,
    labels,
    orphaned,
    filter,
    canFilterMine,
    markAwaiting,
    viewerName,
    activeId,
    onFilter,
    onClearViewer,
    onSelect,
}: {
    threads: Thread[];
    loadState: LoadState;
    onRetry: () => void;
    labels: Map<string, string>;
    orphaned: Set<string>;
    filter: ThreadFilter;
    canFilterMine: boolean;
    /** Editors only: marks the threads waiting for their reply. */
    markAwaiting: boolean;
    /** Set when an editor opened the space filtered to one viewer. */
    viewerName: string | undefined;
    activeId: string | null;
    onFilter: (filter: ThreadFilter) => void;
    onClearViewer: () => void;
    onSelect: (thread: Thread) => void;
}) {
    return (
        // A layer over the mockup on narrow screens, a column beside it otherwise.
        <aside class="absolute inset-0 z-30 flex flex-col border-stone-200 bg-white md:static md:z-auto md:w-80 md:shrink-0 md:border-l">
            <div class="border-stone-100 border-b p-2">
                <Segmented
                    label="Show"
                    fill
                    options={FILTERS.filter((f) => f.value !== 'mine' || canFilterMine)}
                    value={filter}
                    onChange={onFilter}
                />
            </div>
            {viewerName ? (
                <div class="flex items-center gap-2 border-stone-100 border-b bg-stone-50 py-1.5 pr-2 pl-4 text-sm">
                    <span class="truncate" title={viewerName}>
                        Threads started by <span class="font-medium">{viewerName}</span>
                    </span>
                    <span class="ml-auto">
                        <IconButton label="Show everyone's comments" onClick={onClearViewer}>
                            <IconX size={ICON.sm} />
                        </IconButton>
                    </span>
                </div>
            ) : null}
            {loadState !== 'ready' ? (
                <div class="p-4 empty:hidden">
                    {loadState === 'loading' ? (
                        <Spinner />
                    ) : (
                        <LoadFailed message="Could not load all comments." onRetry={onRetry} />
                    )}
                </div>
            ) : null}
            {threads.length ? (
                <ol class="flex-1 divide-y divide-stone-100 overflow-y-auto">
                    {threads.map((thread) => (
                        <ThreadItem
                            key={thread.id}
                            thread={thread}
                            label={labels.get(thread.id) ?? ''}
                            orphaned={orphaned.has(thread.id)}
                            markAwaiting={markAwaiting}
                            active={thread.id === activeId}
                            onSelect={() => onSelect(thread)}
                        />
                    ))}
                </ol>
            ) : loadState === 'ready' ? (
                <p class={`p-6 text-center ${TEXT.secondary}`}>
                    {filter === 'open' ? 'No open comments yet.' : 'Nothing here.'}
                </p>
            ) : null}
        </aside>
    );
}
