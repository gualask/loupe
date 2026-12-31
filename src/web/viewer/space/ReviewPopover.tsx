import type { RefObject } from 'preact';
import type { PinPosition } from '../../../shared/bridge-protocol.ts';
import { NewComment } from '../NewComment.tsx';
import { Popover } from '../Popover.tsx';
import { DRAFT_PIN } from '../pins.ts';
import type { PopoverPoint } from '../placement.ts';
import type { ReviewSession } from '../session/session.ts';
import { ThreadView } from '../ThreadView.tsx';
import { composerKey, type ReviewActions } from './useReviewActions.ts';

export function ReviewPopover({
    session,
    actions,
    labels,
    positions,
    area,
    frame,
    commentButton,
}: {
    session: ReviewSession;
    actions: ReviewActions;
    labels: Map<string, string>;
    positions: Map<string, PinPosition>;
    area: RefObject<HTMLDivElement | null>;
    frame: RefObject<HTMLIFrameElement | null>;
    commentButton: RefObject<HTMLButtonElement | null>;
}) {
    const { composing, openThread } = actions;
    /**
     * Where a popover goes: next to its pin, at the top of the mockup when the mockup hides the
     * pin's element, or below the comment button.
     */
    function popoverPoint(pinId: string | null): PopoverPoint {
        const areaRect = area.current?.getBoundingClientRect();
        const band = { top: areaRect?.top ?? 0, bottom: areaRect?.bottom ?? innerHeight };
        const position = pinId ? positions.get(pinId) : undefined;
        const frameRect = frame.current?.getBoundingClientRect();
        if (position && frameRect) return pinPoint(position, frameRect, band, innerWidth);
        const button = commentButton.current?.getBoundingClientRect();
        return {
            x: button ? button.left + button.width / 2 : innerWidth / 2,
            y: button ? button.bottom : 0,
            placement: 'below',
            ...band,
        };
    }

    if (composing) {
        return (
            <Popover
                locate={() => popoverPoint(composing.target.kind === 'pin' ? DRAFT_PIN : null)}
            >
                <NewComment
                    key={composerKey(composing)}
                    thread={composing}
                    session={session}
                    onReopen={actions.reopen}
                    onClose={actions.close}
                    onCancel={actions.cancel}
                />
            </Popover>
        );
    }
    if (openThread) {
        const pinId = openThread.kind === 'pin' ? openThread.id : null;
        return (
            <Popover key={openThread.id} locate={() => popoverPoint(pinId)}>
                <ThreadView
                    thread={openThread}
                    label={
                        openThread.kind === 'pin'
                            ? `Pin ${labels.get(openThread.id) ?? ''}`
                            : 'General comment'
                    }
                    pinHidden={positions.get(openThread.id)?.elementHidden ?? false}
                    session={session}
                    onClose={actions.close}
                />
            </Popover>
        );
    }

    return null;
}

function pinPoint(
    position: PinPosition,
    frame: DOMRect,
    band: Pick<PopoverPoint, 'top' | 'bottom'>,
    width: number,
): PopoverPoint {
    if (position.elementHidden) {
        // Center the popover on the visible part of a horizontally scrolled mockup.
        const left = Math.max(frame.left, 0);
        const right = Math.min(frame.right, width);
        return { x: (left + right) / 2, y: band.top, placement: 'below', ...band };
    }
    return { x: frame.left + position.x, y: frame.top + position.y, placement: 'side', ...band };
}
