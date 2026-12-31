import type { Signal } from '@preact/signals';
import type { SharedMockup } from '../../../shared/api/projects.ts';
import { ApiError, isClientError } from '../../lib/api.ts';
import { INITIAL_RETRY_MS, nextRetryDelay } from '../../lib/retry.ts';

/** One outstanding check per review, regardless of which event requested it. */
export function createLinkSync({
    shared,
    outdated,
    load,
    connected,
}: {
    shared: Signal<SharedMockup>;
    outdated: Signal<boolean>;
    load: (signal: AbortSignal) => Promise<SharedMockup | undefined>;
    connected: () => boolean;
}) {
    let archiveRevision = 0;
    let checking: AbortController | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;

    function stop() {
        checking?.abort();
        clearTimeout(retry);
    }

    function setArchived(archived: boolean) {
        // Even a duplicate live event supersedes an older request.
        archiveRevision++;
        shared.value = { ...shared.value, archived };
    }

    async function refreshShared(delay = INITIAL_RETRY_MS) {
        stop();
        checking = new AbortController();
        const { signal } = checking;
        const revision = archiveRevision;
        const current = await load(signal).catch((err) => {
            if (
                signal.aborted ||
                !connected() ||
                (err instanceof ApiError && isClientError(err.status))
            )
                return;
            retry = setTimeout(() => void refreshShared(nextRetryDelay(delay)), delay);
        });
        if (!current || signal.aborted || current.version < shared.value.version) return;
        if (current.version > shared.value.version) outdated.value = true;
        shared.value = reconcileLink(shared.value, current, revision === archiveRevision);
    }

    return { setArchived, refreshShared, stop };
}

// Never replace the document under the reviewer's drafts. Earlier versions can only disappear.
function reconcileLink(shown: SharedMockup, current: SharedMockup, acceptArchive: boolean) {
    const available = new Set(current.earlierVersions.map((v) => v.number));
    const earlierVersions = shown.earlierVersions.filter((v) => available.has(v.number));
    const archived = acceptArchive ? current.archived : shown.archived;
    if (archived === shown.archived && earlierVersions.length === shown.earlierVersions.length)
        return shown;
    return { ...shown, archived, earlierVersions };
}
