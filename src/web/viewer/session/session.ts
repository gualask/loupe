import { computed, signal } from '@preact/signals';
import { sharePath } from '../../../shared/api/paths.ts';
import type { SharedMockup } from '../../../shared/api/projects.ts';
import {
    type Author,
    type ShareEvent,
    sameAuthor,
    shareEventSchema,
    type Thread,
    threadsSchema,
    VERSION_HEADER,
} from '../../../shared/api/reviews.ts';
import { api, errorMessage } from '../../lib/api.ts';
import { openEventStream } from '../../lib/event-stream.ts';
import { loginPath } from '../../lib/session.ts';
import { createDraftBoxes } from '../drafts/drafts.ts';
import { createChangeQueue } from './changes.ts';
import { createIdentity } from './identity.ts';
import { createLinkSync } from './link-sync.ts';
import { createThreadActions } from './thread-actions.ts';

/**
 * Client state of a review space: threads and presence, kept in sync through the event stream.
 * Every change is applied optimistically and retried while offline (docs/SPEC.md §5.1).
 */
export function createReviewSession(
    token: string,
    initial: SharedMockup,
    initialKey: string | null,
) {
    const base = sharePath(token);
    const shared = signal(initial);
    const threads = signal<Thread[]>([]);
    const presence = signal<Author[]>([]);
    const error = signal<string>();
    /** Set when the link stops giving access: regenerated, or its mockup deleted. */
    const unavailable = signal(false);
    /** Set once a newer version was uploaded: this space shows a file reviewers moved on from. */
    const outdated = signal(false);
    /** Set once the threads of the current version were loaded. */
    const loaded = signal(false);

    const me = computed(() => shared.value.me);
    /** Whether changes are accepted here at all; a viewer may first need an identity. */
    const mayWrite = computed(() => !outdated.value && !shared.value.archived);
    /** Whether this browser can change things right now: writing is open and it has an identity. */
    const canWrite = computed(() => !!me.value && mayWrite.value);
    const identity = createIdentity({
        base,
        shared,
        key: initialKey,
        mayAct: () => mayWrite.value,
        headers,
        onJoined: () => {
            if (closeStream) connect();
        },
        onIdentityChanged: () => location.reload(),
        onError: (message) => {
            error.value = message;
        },
    });

    function headers(version = shared.value.version) {
        return { [VERSION_HEADER]: String(version), ...identity.keyHeader() };
    }

    async function loadThreads(version = initial.version, signal?: AbortSignal) {
        // A removed version has no surviving comments. Its drafts can still be offered as text.
        if (
            version < initial.version &&
            !shared.value.earlierVersions.some((v) => v.number === version)
        ) {
            return [];
        }
        return api.get(`${base}/threads`, threadsSchema, headers(version), signal);
    }

    const changes = createChangeQueue({
        onRejected: (err) => {
            // An editor's session ended: sign in again, then come back here.
            if (err.status === 401 && me.value?.kind === 'editor') {
                location.assign(loginPath(location.pathname + location.search));
            } else if (err.code === 'version_changed') {
                // A newer version is shown as a notice to reload rather than as an error.
                outdated.value = true;
            } else if (err.code === 'archived') {
                // Archived meanwhile, and its event missed: the space closes to changes.
                link.setArchived(true);
            } else {
                error.value = errorMessage(err);
            }
        },
        load: loadThreads,
        show: (list) => {
            threads.value = list;
            if (!outdated.value) loaded.value = true;
        },
        apply: applyEvent,
    });
    const drafts = createDraftBoxes(initial.mockupId);
    const { upsert, dropThread, ...actions } = createThreadActions({
        base,
        headers,
        shared,
        threads,
        drafts,
        join: identity.join,
        mayWrite,
        perform: changes.perform,
    });

    const link = createLinkSync({
        shared,
        outdated,
        load: identity.reconcileIdentity,
        connected: () => !!closeStream,
    });

    /** Shows a viewer's new name wherever they appear. */
    function showName(viewer: Extract<Author, { kind: 'viewer' }>) {
        const named = (author: Author) => (sameAuthor(author, viewer) ? viewer : author);
        threads.value = threads.value.map((thread) => renamedThread(thread, named));
        presence.value = presence.value.map(named);
        if (me.value) shared.value = { ...shared.value, me: named(me.value) };
    }

    function applyEvent(event: ShareEvent) {
        if (event.type === 'thread') upsert(event.thread);
        else if (event.type === 'thread-deleted') dropThread(event.id);
        else if (event.type === 'viewer') showName(event.viewer);
    }

    /** Only replay events that affect the thread list when that list finishes loading. */
    function receive(event: ShareEvent) {
        if (event.type === 'presence') presence.value = event.participants;
        else if (event.type === 'archived') link.setArchived(event.archived);
        else if (event.type === 'version-deleted') {
            const earlierVersions = shared.value.earlierVersions.filter(
                (version) => version.number !== event.number,
            );
            shared.value = { ...shared.value, earlierVersions };
        } else changes.receive(event);
    }

    let closeStream: (() => void) | undefined;

    /** (Re)opens the event stream; called again once the viewer has an identity. */
    function connect() {
        closeStream?.();
        closeStream = openEventStream(`/api${base}/events`, headers(), {
            schema: shareEventSchema,
            // Check the link after subscribing, including on the first connection. The
            // mockup may have changed since the page loaded, even with no threads to load.
            onOpen() {
                changes.resync();
                void link.refreshShared();
            },
            onInitialFailure: changes.resync,
            onEvent: receive,
            onRefused: (code) => {
                if (code === 'version_changed') {
                    outdated.value = true;
                    void link.refreshShared();
                    // This version is still readable even if the stream never opened.
                    if (!loaded.value) changes.resync();
                } else unavailable.value = true;
            },
        });
    }

    return {
        shared,
        threads,
        loadThreads,
        drafts,
        presence,
        saveState: changes.saveState,
        threadLoad: changes.loadState,
        retryThreads() {
            if (changes.loadState.value === 'failed') changes.resync();
        },
        error,
        unavailable,
        outdated,
        loaded,
        me,
        mayWrite,
        canWrite,
        identity,
        connect,
        disconnect() {
            link.stop();
            closeStream?.();
            closeStream = undefined;
        },
        refreshShared: link.refreshShared,

        ...actions,
    };
}

export type ReviewSession = ReturnType<typeof createReviewSession>;

// Preserve the exact object for unrelated threads so pending confirmations still apply.
function renamedThread(thread: Thread, rename: (author: Author) => Author) {
    const author = rename(thread.author);
    if (author === thread.author && thread.comments.every((c) => rename(c.author) === c.author)) {
        return thread;
    }
    return {
        ...thread,
        author,
        comments: thread.comments.map((comment) => ({
            ...comment,
            author: rename(comment.author),
        })),
    };
}
