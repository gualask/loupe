import { useEffect, useState } from 'preact/hooks';
import type {
    BridgeMessage,
    BridgePin,
    PinPosition,
    ShortcutKey,
} from '../../../shared/bridge-protocol.ts';
import { type Bridge, useBridge } from '../../lib/bridge.ts';
import { isReport, useMockupReports } from '../../lib/mockup-reports.ts';
import { DRAFT_PIN } from '../pins.ts';
import type { ReviewActions } from './useReviewActions.ts';

export function useReviewBridges(
    actions: ReviewActions,
    pins: BridgePin[],
    shortcut: (key: ShortcutKey) => void,
) {
    const [positions, setPositions] = useState(new Map<string, PinPosition>());
    const reports = useMockupReports();
    const { inspecting } = actions;
    const openId = actions.openThread?.id;
    function onBridgeMessage(message: BridgeMessage) {
        if (message.type === 'loupe:picked') {
            actions.pick(message.anchor);
        } else if (message.type === 'loupe:inspect-cancelled') {
            if (inspecting) actions.close();
        } else if (message.type === 'loupe:pin-clicked' && message.id !== DRAFT_PIN) {
            if (openId === message.id) actions.close();
            else actions.select(message.id);
        } else if (message.type === 'loupe:positions') {
            setPositions(new Map(message.positions.map((p) => [p.id, p])));
        } else if (message.type === 'loupe:key') {
            shortcut(message.key);
        } else if (isReport(message)) {
            reports.handle(message);
        }
    }

    const bridge = useBridge(onBridgeMessage);
    // The earlier version takes no pins: only shortcuts typed inside it are heard, and what it
    // reports about the mockup.
    const compareBridge = useBridge((message) => {
        if (message.type === 'loupe:key') shortcut(message.key);
        else if (isReport(message)) reports.handle(message);
    });

    usePinSync(bridge, pins, actions);
    return { bridge, compareBridge, positions, reports };
}

function usePinSync(
    { connection, send }: Bridge,
    pins: BridgePin[],
    { inspecting, composing }: ReviewActions,
) {
    // Pins are rebuilt on every render; comparing them as JSON sends them to the mockup only
    // when they actually change, or when a new bridge started.
    const pinsMessage = JSON.stringify(pins);
    useEffect(() => {
        if (connection) send({ type: 'loupe:pins', pins: JSON.parse(pinsMessage) });
    }, [connection, send, pinsMessage]);
    const restoredPin = composing?.target.kind === 'pin' && composing.body && composing.target.id;
    useEffect(() => {
        if (connection && restoredPin) send({ type: 'loupe:scroll-to', id: DRAFT_PIN });
    }, [connection, send, restoredPin]);
    useEffect(() => {
        if (connection) send({ type: 'loupe:inspect', enabled: inspecting });
    }, [connection, send, inspecting]);
}
