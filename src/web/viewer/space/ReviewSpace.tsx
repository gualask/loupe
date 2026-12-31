import { useCallback, useMemo, useRef, useState } from 'preact/hooks';
import { useLocation } from 'preact-iso';
import type { SharedMockup } from '../../../shared/api/projects.ts';
import { sameAuthor, type Thread } from '../../../shared/api/reviews.ts';
import type { ShortcutKey } from '../../../shared/bridge-protocol.ts';
import { MockupFrame } from '../../components/MockupFrame.tsx';
import { MockupNotices } from '../../components/MockupNotices.tsx';
import { logout } from '../../lib/session.ts';
import { Badge } from '../../ui/Badge.tsx';
import { WARNING_BANNER_CLASS } from '../../ui/styles.ts';
import { ComparePane } from '../ComparePane.tsx';
import { HelpDialog, NameDialog } from '../dialogs.tsx';
import { ErrorToast } from '../ErrorToast.tsx';
import { filterThreads, type ThreadFilter } from '../filters.ts';
import { NewVersionNotice } from '../NewVersionNotice.tsx';
import { PaneBar, Preview } from '../Preview.tsx';
import { ProfileMenu } from '../ProfileMenu.tsx';
import { bridgePins, pinLabels } from '../pins.ts';
import { useShortcuts } from '../shortcuts.ts';
import { ThreadPanel } from '../ThreadPanel.tsx';
import { ReviewHeader } from './ReviewHeader.tsx';
import { ReviewPopover } from './ReviewPopover.tsx';
import { ReviewTools, SaveStatus } from './ReviewTools.tsx';
import { useReviewActions } from './useReviewActions.ts';
import { useReviewBridges } from './useReviewBridges.ts';
import { useReviewSession } from './useReviewSession.ts';

type DialogName = 'name' | 'help';

function panelCoversMockup() {
    return (
        getComputedStyle(document.documentElement)
            .getPropertyValue('--review-panel-overlay')
            .trim() === '1'
    );
}

/** The shared review space behind a share link: mockup, pins, threads and presence. */
export function ReviewSpace({
    token,
    shared: initial,
    viewerKey,
    onUnavailable,
}: {
    token: string;
    shared: SharedMockup;
    viewerKey: string | null;
    /** The link stopped giving access while open. */
    onUnavailable: () => void;
}) {
    const session = useReviewSession(token, initial, viewerKey, onUnavailable);

    const { path, query, route } = useLocation();
    const commentButton = useRef<HTMLButtonElement>(null);
    // Below the header and notices: where popovers stay.
    const area = useRef<HTMLDivElement>(null);

    const shared = session.shared.value;
    const me = session.me.value;
    const isEditor = me?.kind === 'editor';
    const threads = session.threads.value;
    const threadLoad = session.threadLoad.value;
    const mayWrite = session.mayWrite.value;
    const canRename = mayWrite && !isEditor;

    const [pinsHidden, setPinsHidden] = useState(false);
    const [filter, setFilter] = useState<ThreadFilter>('open');
    // Null fills the window.
    const [viewportWidth, setViewportWidth] = useState<number | null>(null);
    const comparison = useComparison(shared.earlierVersions);
    const [panelOpen, setPanelOpen] = useState(() => !panelCoversMockup());
    const [dialog, setDialog] = useState<DialogName | null>(null);
    const labels = useMemo(() => pinLabels(threads), [threads]);

    const outdated = session.outdated.value;
    const revealMockup = useCallback(() => {
        if (panelCoversMockup()) setPanelOpen(false);
    }, []);
    const actions = useReviewActions(session, revealMockup);
    const { inspecting, composing, openThread, startPin, startComment } = actions;
    const openId = openThread?.id ?? null;

    const viewerFilter = query.viewer;
    const listed = filterThreads(threads, { filter, viewerId: viewerFilter, me });

    const pins = bridgePins({
        threads,
        listed,
        labels,
        openId,
        hidden: pinsHidden,
        draft:
            composing?.target.kind === 'pin' && me
                ? { anchor: composing.target.anchor, author: me }
                : null,
    });

    /** Signs out and stays on the link, which reloads as a guest, or as the viewer they were. */
    async function signOut() {
        await logout();
        location.reload();
    }

    function select(thread: Thread) {
        revealMockup();
        actions.select(thread.id);
        if (thread.kind === 'pin') {
            setPinsHidden(false);
            bridge.send({ type: 'loupe:scroll-to', id: thread.id });
        }
    }

    /** Hiding pins also closes the open pin's thread, which would have nothing to point at. */
    function togglePins() {
        if (!pinsHidden && openThread?.kind === 'pin') actions.close();
        setPinsHidden(!pinsHidden);
    }

    function shortcut(key: ShortcutKey) {
        // Any dialog, its own or a confirmation, holds the keys until it closes.
        if (document.querySelector('dialog[open]')) return;
        if (key === 'Escape') actions.cancel();
        else if (key === 'p') startPin();
        else if (key === 'c') startComment();
        else if (key === 'h') togglePins();
        else setDialog('help');
    }

    const { bridge, compareBridge, positions, reports } = useReviewBridges(actions, pins, shortcut);
    useShortcuts(shortcut);

    const viewerName = viewerFilter
        ? (threads.find((t) => t.author.id === viewerFilter)?.author.displayName ?? 'one viewer')
        : undefined;
    const orphaned = new Set([...positions.values()].filter((p) => p.orphaned).map((p) => p.id));
    const error = session.error.value;

    return (
        <div class="flex h-dvh flex-col bg-stone-100">
            <ReviewHeader
                name={shared.name}
                archived={shared.archived}
                backHref={isEditor ? `/mockups/${shared.mockupId}` : undefined}
                status={<SaveStatus state={session.saveState.value} />}
                tools={
                    <ReviewTools
                        commentRef={commentButton}
                        inspecting={inspecting}
                        mayWrite={mayWrite}
                        onPin={startPin}
                        onComment={startComment}
                    />
                }
                viewportWidth={viewportWidth}
                comparing={!!comparison.shown}
                pinsHidden={pinsHidden}
                me={
                    <ProfileMenu
                        me={me}
                        canRename={canRename}
                        hint={canRename && session.identity.nameHint.value}
                        onName={() => setDialog('name')}
                        onHelp={() => setDialog('help')}
                        onSignOut={isEditor ? () => void signOut() : undefined}
                        onDismissHint={session.identity.dismissNameHint}
                    />
                }
                others={
                    // Their own avatar is the profile menu, not one of the others.
                    me
                        ? session.presence.value.filter((author) => !sameAuthor(author, me))
                        : session.presence.value
                }
                openCount={threads.filter((t) => t.status === 'open').length}
                threadLoad={threadLoad}
                panelOpen={panelOpen}
                onViewport={setViewportWidth}
                onToggleCompare={comparison.toggle}
                onTogglePins={togglePins}
                onTogglePanel={() => setPanelOpen((open) => !open)}
            />
            {outdated ? <NewVersionNotice class={WARNING_BANNER_CLASS} /> : null}
            <div class="shrink-0 px-4 py-3 empty:hidden">
                <MockupNotices
                    reports={reports}
                    permissions={shared.permissions}
                    showSettings={isEditor}
                />
            </div>
            <div ref={area} class="relative flex min-h-0 flex-1">
                {/* The current version keeps its place in the tree as a comparison opens and
                    closes, so its frame does not reload. */}
                <main class={`flex min-w-0 flex-1 ${comparison.stacked ? 'flex-col' : ''}`}>
                    {comparison.shown ? (
                        <ComparePane
                            name={shared.name}
                            versions={shared.earlierVersions}
                            shown={comparison.shown}
                            stacked={comparison.stacked}
                            viewportWidth={viewportWidth}
                            permissions={shared.permissions}
                            bridge={compareBridge}
                            onShow={comparison.show}
                            onToggleLayout={comparison.toggleLayout}
                            onClose={comparison.close}
                        />
                    ) : null}
                    <div class="flex min-h-0 min-w-0 flex-1 flex-col">
                        {comparison.shown ? (
                            <PaneBar>
                                <span class="font-medium text-sm text-stone-900">
                                    Version {shared.version}
                                </span>
                                <Badge tone="good">Current</Badge>
                            </PaneBar>
                        ) : null}
                        <Preview width={viewportWidth}>
                            <MockupFrame
                                bridge={bridge}
                                src={shared.contentUrl}
                                permissions={shared.permissions}
                                title={shared.name}
                                class="h-full w-full"
                            />
                        </Preview>
                    </div>
                </main>
                {panelOpen ? (
                    <ThreadPanel
                        threads={listed}
                        loadState={threadLoad}
                        onRetry={session.retryThreads}
                        labels={labels}
                        orphaned={orphaned}
                        filter={filter}
                        canFilterMine={!!me}
                        // Not where no reply can be written: archived mockups, older versions.
                        markAwaiting={shared.canModerate && mayWrite}
                        viewerName={viewerName}
                        activeId={openId}
                        onFilter={setFilter}
                        onClearViewer={() => route(path)}
                        onSelect={select}
                    />
                ) : null}
            </div>
            <ReviewPopover
                session={session}
                actions={actions}
                area={area}
                commentButton={commentButton}
                frame={bridge.frame}
                labels={labels}
                positions={positions}
            />
            {error ? (
                <ErrorToast
                    message={error}
                    onDismiss={() => {
                        session.error.value = undefined;
                    }}
                />
            ) : null}
            {dialog === 'name' ? (
                <NameDialog
                    current={me?.displayName ?? ''}
                    canRename={canRename}
                    onSubmit={async (name) => {
                        await session.identity.setName(name);
                        setDialog(null);
                    }}
                    onClose={() => setDialog(null)}
                />
            ) : null}
            {dialog === 'help' ? <HelpDialog onClose={() => setDialog(null)} /> : null}
        </div>
    );
}

function useComparison(versions: SharedMockup['earlierVersions']) {
    const [selected, show] = useState<number | null>(null);
    const [stacked, setStacked] = useState(false);
    // Deleting the selected version closes the comparison.
    const shown = versions.find((version) => version.number === selected);
    const latest = versions[0];

    return {
        shown,
        stacked,
        show,
        toggle: latest ? () => show(shown ? null : latest.number) : undefined,
        toggleLayout: () => setStacked((value) => !value),
        close: () => show(null),
    };
}
