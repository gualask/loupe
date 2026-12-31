import { type Signal, signal } from '@preact/signals';
import { sharePath } from '../../../shared/api/paths.ts';
import { type SharedMockup, sharedMockupSchema } from '../../../shared/api/projects.ts';
import {
    type Author,
    registeredViewerSchema,
    sameAuthor,
    VIEWER_KEY_HEADER,
    viewerSchema,
} from '../../../shared/api/reviews.ts';
import { api, errorMessage } from '../../lib/api.ts';
import { storage } from '../../lib/storage.ts';
import { checkIdentity, viewerKeyForCheck } from './identity-check.ts';
import { createRegistration } from './registration.ts';

// The viewer key belongs to the mockup, so it survives a regenerated link. Remembering which
// mockup a link opens lets the first request already carry the key.
const viewerKeyName = (mockupId: string) => `viewer:${mockupId}`;
const linkMockupName = (token: string) => `link:${token}`;
// The name a viewer chose, used again on the next mockups they comment on.
const NAME_KEY = 'name';
// Set once the viewer closed the hint inviting them to choose a name, or chose one.
const NAME_HINT_KEY = 'name-hint';

const keyHeader = (key: string | null): Record<string, string> =>
    key ? { [VIEWER_KEY_HEADER]: key } : {};

/**
 * Loads a share link as the current browser sees it: editors through their session, viewers
 * through the viewer key stored for that mockup.
 */
export async function loadSharedMockup(token: string) {
    const knownMockupId = storage.get(linkMockupName(token));
    const sentKey = knownMockupId ? storage.get(viewerKeyName(knownMockupId)) : null;
    const shared = await api.get(sharePath(token), sharedMockupSchema, keyHeader(sentKey));
    storage.set(linkMockupName(token), shared.mockupId);
    // Editors are recognized by their session; a viewer key is then ignored.
    if (shared.me) return { shared, key: shared.me.kind === 'viewer' ? sentKey : null };

    const name = viewerKeyName(shared.mockupId);
    const key = storage.get(name);
    if (!key) return { shared, key: null };
    // Unknown link (e.g. regenerated): identify with the mockup's key now.
    if (key !== sentKey) {
        const identified = await api.get(sharePath(token), sharedMockupSchema, keyHeader(key));
        if (identified.me) {
            return { shared: identified, key: identified.me.kind === 'viewer' ? key : null };
        }
    }
    // Never clear a key another tab saved while this request was in flight.
    if (storage.get(name) === key) storage.remove(name);
    return { shared, key: null };
}

/**
 * Who this browser is on a share link (docs/SPEC.md §4.3). A viewer without an identity joins on
 * their first change, under the name they chose before or a generated one, and may rename
 * themselves; `shared.me` follows both.
 */
export function createIdentity({
    base,
    shared,
    key: initialKey,
    mayAct,
    headers,
    onJoined,
    onIdentityChanged,
    onError,
}: {
    /** API path of the share link. */
    base: string;
    shared: Signal<SharedMockup>;
    key: string | null;
    /** Whether changes are accepted here at all: not on archived or outdated versions. */
    mayAct: () => boolean;
    /** Headers of a change, with the viewer key. */
    headers: () => Record<string, string>;
    /** Runs once this browser joined, e.g. to reconnect the event stream with the new key. */
    onJoined: () => void;
    /** A different account requires a new session with its own permissions. */
    onIdentityChanged: () => void;
    /** Reports a failed join, which a first change triggers without a form to show it. */
    onError: (message: string) => void;
}) {
    /** Whether to invite the viewer to replace the generated name they were given. */
    const nameHint = signal(false);
    const { mockupId } = shared.value;
    const keyName = viewerKeyName(mockupId);
    let key = initialKey;

    function identify(viewer: Author, viewerKey: string) {
        key = viewerKey;
        shared.value = { ...shared.value, me: viewer };
        onJoined();
    }

    const snapshot = () => ({ key, stored: storage.get(keyName), shared: shared.value });

    /** Reuse the identity check's response to refresh the review without a second request. */
    async function reconcileIdentity(signal?: AbortSignal) {
        const before = snapshot();
        const candidate = viewerKeyForCheck(before);
        const current = await api.get(base, sharedMockupSchema, keyHeader(candidate), signal);
        if (signal?.aborted) return;
        const decision = checkIdentity(before, snapshot(), current);
        if (decision.kind === 'stale') return;
        if (decision.kind === 'changed') {
            onIdentityChanged();
            return;
        }
        if (decision.kind === 'join') identify(decision.viewer, decision.key);
        return current;
    }

    const ensureIdentity = createRegistration({
        keyName,
        joined: () => !!shared.value.me,
        mayAct,
        reconcileIdentity,
        register: (displayName) =>
            api.post(`${base}/viewers`, registeredViewerSchema, { displayName }),
        defaultName: () => storage.get(NAME_KEY) ?? '',
        accept({ viewer, key }, displayName) {
            identify(viewer, key);
            if (!displayName && !storage.get(NAME_HINT_KEY)) nameHint.value = true;
        },
    });

    function dismissNameHint() {
        nameHint.value = false;
        storage.set(NAME_HINT_KEY, 'dismissed');
    }

    return {
        nameHint,
        dismissNameHint,

        /** The viewer key header, once this browser has a key. */
        keyHeader: () => keyHeader(key),

        reconcileIdentity,

        watch(changed: () => void) {
            const checkKey = () => {
                const stored = storage.get(keyName);
                if (stored && stored !== key && shared.value.me?.kind !== 'editor') changed();
            };
            const stop = storage.watch(keyName, checkKey);
            const stopHint = storage.watch(NAME_HINT_KEY, () => {
                nameHint.value = false;
            });
            // Close the gap between loading the link and installing the listener.
            checkKey();
            return () => {
                stop();
                stopHint();
            };
        },

        /**
         * Gives this browser an identity if it has none yet; resolves to whether it can now act
         * as someone.
         */
        async join() {
            if (!mayAct()) return false;
            if (shared.value.me) return true;
            try {
                await ensureIdentity();
                return !!shared.value.me && mayAct();
            } catch (err) {
                onError(errorMessage(err));
                return false;
            }
        },

        /** Sets the viewer's name, joining if needed, and remembers it for the next mockups. */
        async setName(displayName: string) {
            await ensureIdentity(displayName);
            const before = shared.value.me;
            if (before?.kind !== 'viewer' || !mayAct()) return;
            let confirmed = before;
            if (before.displayName !== displayName.trim()) {
                confirmed = await api.patch(
                    `${base}/viewers/me`,
                    viewerSchema,
                    { displayName },
                    headers(),
                );
                // A live rename replaces the viewer. Only remember a matching confirmation.
                const current = shared.value.me;
                if (current === before) shared.value = { ...shared.value, me: confirmed };
                else if (
                    !current ||
                    !sameAuthor(current, confirmed) ||
                    current.displayName !== confirmed.displayName
                )
                    return;
            }
            storage.set(NAME_KEY, confirmed.displayName);
            dismissNameHint();
        },
    };
}
