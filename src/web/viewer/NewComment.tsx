import { IconX } from '@tabler/icons-preact';
import type { ThreadTarget } from '../../shared/api/reviews.ts';
import { IconButton } from '../ui/IconButton.tsx';
import { ICON, TEXT } from '../ui/styles.ts';
import { Composer } from './Composer.tsx';
import { savePinDraft } from './drafts/pin-drafts.ts';
import { PopoverHeader } from './Popover.tsx';
import type { ReviewSession } from './session/session.ts';

/**
 * A new thread being written. `body` refills the box after the server rejected it, `notice`
 * explains text already in it.
 */
export type NewThread = { target: ThreadTarget; body?: string; notice?: string };

/**
 * The box closes as it sends. A rejected text comes back through `onReopen` unless the version
 * changed, in which case draft recovery offers it after the reload.
 */
export function NewComment({
    thread,
    session,
    onReopen,
    onClose,
    onCancel,
}: {
    thread: NewThread;
    session: ReviewSession;
    onReopen: (thread: NewThread) => void;
    onClose: () => void;
    onCancel: () => void;
}) {
    const { mockupId, version } = session.shared.value;
    const { target } = thread;

    async function submit(body: string) {
        onClose();
        const saved = await session.createThread(target, body);
        if (!saved && !session.outdated.value) onReopen({ target, body });
    }

    return (
        <div>
            <PopoverHeader
                title={
                    <span class="font-semibold">
                        {target.kind === 'pin' ? 'New pin' : 'General comment'}
                    </span>
                }
            >
                <IconButton label="Cancel" shortcut="Esc" onClick={onCancel}>
                    <IconX size={ICON.md} />
                </IconButton>
            </PopoverHeader>
            <div class="flex flex-col gap-2 px-3 py-2.5">
                {thread.notice ? <p class={TEXT.warning}>{thread.notice}</p> : null}
                <Composer
                    placeholder="Add a comment…"
                    initial={thread.body}
                    draft={target.kind === 'general' ? session.drafts.general : undefined}
                    onTextChange={(body) => {
                        if (target.kind === 'pin')
                            savePinDraft(mockupId, { target, version, body });
                    }}
                    disabled={!session.canWrite.value}
                    onSubmit={submit}
                    onCancel={onCancel}
                />
            </div>
        </div>
    );
}
