import { IconArchiveOff, IconMessages, IconUpload } from '@tabler/icons-preact';
import { useState } from 'preact/hooks';
import { useLocation, useRoute } from 'preact-iso';
import type { Mockup } from '../../shared/api/projects.ts';
import { AppShell } from '../components/AppShell.tsx';
import { EarlierVersionsDialog } from '../components/EarlierVersionsDialog.tsx';
import { HtmlFileButton } from '../components/HtmlFileButton.tsx';
import { MockupFrame } from '../components/MockupFrame.tsx';
import { MockupMenu } from '../components/MockupMenu.tsx';
import { MockupNotices } from '../components/MockupNotices.tsx';
import { RenameMockupDialog } from '../components/RenameMockupDialog.tsx';
import { ReviewersPanel } from '../components/ReviewersPanel.tsx';
import { SharePanel } from '../components/SharePanel.tsx';
import { useBridge } from '../lib/bridge.ts';
import { useAction } from '../lib/form.ts';
import { formatDate, uploadedFrom } from '../lib/format.ts';
import { isReport, useMockupReports } from '../lib/mockup-reports.ts';
import { deleteMockup, loadMockupDetail, setArchived, uploadVersion } from '../lib/mockups.ts';
import { useResource } from '../lib/resource.ts';
import { mockupContentSrc, reviewSpaceHref } from '../lib/share.ts';
import { Badge } from '../ui/Badge.tsx';
import { Button } from '../ui/Button.tsx';
import { FormError } from '../ui/FormError.tsx';
import { LoadStatus } from '../ui/LoadStatus.tsx';
import { Notice } from '../ui/Notice.tsx';
import { PageHeader } from '../ui/PageHeader.tsx';
import { buttonClass, CARD_CLASS, ICON } from '../ui/styles.ts';

export function MockupPage() {
    const { params } = useRoute();
    const { route } = useLocation();
    const resource = useResource<Mockup>(params.id ?? '', loadMockupDetail);
    const [dialog, setDialog] = useState<'rename' | 'versions'>();
    // Uploads, archiving and deleting, one at a time.
    const action = useAction();

    if (resource.status !== 'ready') {
        return (
            <AppShell>
                <LoadStatus resource={resource} missing="Mockup not found." />
            </AppShell>
        );
    }

    const mockup = resource.data;
    const replaceMockup = (updated: Mockup) => resource.update(() => updated);
    const projectHref = `/projects/${mockup.project.id}`;

    const uploadFile = (file: File) =>
        action.run(async () => {
            const updated = await uploadVersion(mockup, file, replaceMockup);
            if (updated) replaceMockup(updated);
        }, 'upload');

    const archive = (value: boolean) =>
        action.run(async () => replaceMockup(await setArchived(mockup, value)));

    const remove = () =>
        action.run(async () => {
            if (await deleteMockup(mockup)) route(projectHref);
        });

    // Where and when the current version came from, on hover of its badge.
    const uploaded = uploadedFrom(mockup.version);

    return (
        <AppShell
            fitScreen
            workspace={mockup.project.owner}
            trail={[{ href: projectHref, label: mockup.project.name }]}
        >
            <div class="flex flex-col gap-6 lg:min-h-0 lg:flex-1">
                {/* Frequent actions in sight; managing the mockup behind the menu, away from
                    them, with Delete last. */}
                <PageHeader
                    title={mockup.name}
                    // Which version the link shows, since its comments start from zero.
                    badges={<Badge title={uploaded}>{`v${mockup.version.number}`}</Badge>}
                    actions={
                        <>
                            {mockup.archivedAt ? null : (
                                <UploadVersionButton
                                    pending={action.pending}
                                    uploading={action.running === 'upload'}
                                    onFile={uploadFile}
                                />
                            )}
                            <a href={reviewSpaceHref(mockup)} class={buttonClass()}>
                                <IconMessages size={ICON.md} />
                                Open review space
                            </a>
                            <MockupMenu
                                mockup={mockup}
                                size="lg"
                                disabled={action.pending}
                                onRename={() => setDialog('rename')}
                                onSetArchived={archive}
                                onEarlierVersions={() => setDialog('versions')}
                                onDelete={remove}
                            />
                        </>
                    }
                />
                {/* Right below the header, so a mistaken archiving is undone in place. */}
                {mockup.archivedAt ? (
                    <ArchiveNotice
                        archivedAt={mockup.archivedAt}
                        pending={action.pending}
                        onUnarchive={() => archive(false)}
                    />
                ) : null}
                <FormError message={action.error} />
                {/* Side by side on wide screens, within the window: only the preview and the
                    reviewers scroll, each on its own, so sharing stays in reach. Columns may shrink
                    below their content, so long names truncate instead of widening the page. */}
                <div class="grid grid-cols-[minmax(0,1fr)] gap-6 lg:min-h-0 lg:flex-1 lg:grid-cols-[minmax(0,1fr)_22rem]">
                    {/* Keyed by version, so a new upload replaces the preview and its notices. */}
                    <MockupPreview key={mockup.version.number} mockup={mockup} />
                    <div class="flex flex-col gap-6 lg:min-h-0">
                        <div class={CARD_CLASS}>
                            <SharePanel mockup={mockup} onChange={replaceMockup} />
                        </div>
                        <div class={`flex flex-col overflow-hidden lg:min-h-0 ${CARD_CLASS}`}>
                            <ReviewersPanel
                                key={`${mockup.version.number}:${JSON.stringify(mockup.activity)}`}
                                mockup={mockup}
                            />
                        </div>
                    </div>
                </div>
            </div>
            {dialog === 'rename' ? (
                <RenameMockupDialog
                    mockup={mockup}
                    onSaved={(updated) => {
                        replaceMockup(updated);
                        setDialog(undefined);
                    }}
                    onClose={() => setDialog(undefined)}
                />
            ) : null}
            {dialog === 'versions' ? (
                <EarlierVersionsDialog mockup={mockup} onClose={() => setDialog(undefined)} />
            ) : null}
        </AppShell>
    );
}

/**
 * The current version as reviewers see it, below the notices about it. It takes no pins: its
 * bridge only reports what the mockup uses and links to.
 */
function MockupPreview({ mockup }: { mockup: Mockup }) {
    const reports = useMockupReports();
    const bridge = useBridge((message) => {
        if (isReport(message)) reports.handle(message);
    });
    return (
        <div class="flex flex-col gap-3 lg:min-h-0">
            <MockupNotices
                reports={reports}
                permissions={mockup.permissions}
                showSettings
                externalRefs={mockup.version.externalRefs}
            />
            <div class={`overflow-hidden lg:min-h-0 lg:flex-1 ${CARD_CLASS}`}>
                <MockupFrame
                    bridge={bridge}
                    src={mockupContentSrc(mockup)}
                    permissions={mockup.permissions}
                    title={`Preview of ${mockup.name}`}
                    class="h-[70vh] w-full lg:h-full"
                />
            </div>
        </div>
    );
}

function UploadVersionButton({
    pending,
    uploading,
    onFile,
}: {
    pending: boolean;
    uploading: boolean;
    onFile: (file: File) => void;
}) {
    return (
        <HtmlFileButton
            variant="ghost"
            disabled={pending}
            title="Same link and reviewers; the new version starts without comments."
            onFile={onFile}
        >
            <IconUpload size={ICON.md} />
            {uploading ? (
                'Uploading…'
            ) : (
                // Short on phones, so the actions fit on one row.
                <span>
                    Upload
                    <span class="hidden sm:inline"> new version</span>
                </span>
            )}
        </HtmlFileButton>
    );
}

function ArchiveNotice({
    archivedAt,
    pending,
    onUnarchive,
}: {
    archivedAt: string;
    pending: boolean;
    onUnarchive: () => void;
}) {
    return (
        <Notice tone="neutral">
            <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                <p>
                    Archived on {formatDate(archivedAt)}. The comments stay readable through the
                    link. No one can add or change comments.
                </p>
                <Button variant="secondary" size="sm" disabled={pending} onClick={onUnarchive}>
                    <IconArchiveOff size={ICON.md} />
                    Unarchive
                </Button>
            </div>
        </Notice>
    );
}
