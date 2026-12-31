import { uploadPaths } from '../../shared/api/paths.ts';
import {
    type Mockup,
    type MockupDetail,
    mockupDetailSchema,
    mockupSchema,
    threadCount,
    versionUploadFields,
} from '../../shared/api/projects.ts';
import { nextVersionNumber } from '../../shared/api/versions.ts';
import { ApiError, api } from './api.ts';
import { confirmDialog } from './confirm.ts';
import { plural } from './format.ts';

/** The detail page and upload confirmation both need the latest visible comment id. */
export const loadMockupDetail = (id: string) => api.get(`/mockups/${id}`, mockupDetailSchema);

// Every change to a mockup goes through here, with the confirmation it needs. A change the user
// cancels resolves to undefined or false.

export const uploadMockup = (projectId: string, file: File) =>
    api.upload(uploadPaths.mockup(projectId), mockupSchema, file);

export const renameMockup = (mockup: Mockup, name: string) =>
    api.patch(`/mockups/${mockup.id}`, mockupSchema, { name });

export const setArchived = (mockup: Mockup, archived: boolean) =>
    api.patch(`/mockups/${mockup.id}`, mockupSchema, { archived });

/** Keep the selected file across conflicts. Every retry needs a fresh confirmation. */
export async function uploadVersion(
    mockup: Mockup,
    file: File,
    onRefresh?: (current: Mockup) => void,
) {
    let previous = mockup.version.number;
    let retry = false;
    for (;;) {
        const current = await loadMockupDetail(mockup.id);
        onRefresh?.(current);
        if (current.archivedAt || !(await confirmVersion(current, previous, retry))) return;
        try {
            return await api.upload(
                uploadPaths.version(mockup.id),
                mockupSchema,
                file,
                versionUploadFields(current),
            );
        } catch (error) {
            rethrowUnlessStaleUpload(error);
            previous = current.version.number;
            retry = true;
        }
    }
}

function rethrowUnlessStaleUpload(error: unknown) {
    if (!(error instanceof ApiError && error.status === 409 && error.code === 'stale_upload')) {
        throw error;
    }
}

function confirmVersion(current: MockupDetail, previous: number, retry: boolean) {
    const { number } = current.version;
    const threads = threadCount(current.activity);
    if (!threads && number === previous && !retry) return true;
    const reason =
        number !== previous
            ? `Version ${number} replaced version ${previous}. `
            : retry
              ? 'Feedback has changed. '
              : '';
    const feedback = threads
        ? `Uploading will hide ${plural(threads, 'comment thread')} on version ${number}.`
        : `Version ${number} has no comment threads.`;
    return confirmDialog({
        title: `Upload version ${nextVersionNumber(number)}?`,
        message: `${reason}${feedback} The share link stays the same.`,
        confirmLabel: 'Upload',
    });
}

/** Deletes an earlier version, with its comments; resolves to whether it was deleted. */
export async function deleteVersion(mockup: Mockup, number: number) {
    const confirmed = await confirmDialog({
        title: `Delete version ${number}?`,
        message:
            'Its comments will be lost too, and reviewers will no longer be able to compare with it. This cannot be undone.',
        confirmLabel: 'Delete version',
        danger: true,
    });
    if (!confirmed) return false;
    await api.delete(`${uploadPaths.version(mockup.id)}/${number}`);
    return true;
}

export async function regenerateShareLink(mockup: Mockup) {
    const confirmed = await confirmDialog({
        title: 'Create a new link?',
        message: 'The current link will stop working for everyone.',
        confirmLabel: 'Create new link',
        danger: true,
    });
    if (!confirmed) return undefined;
    return api.post(`/mockups/${mockup.id}/share/regenerate`, mockupSchema);
}

export async function deleteMockup(mockup: Mockup) {
    const confirmed = await confirmDialog({
        title: `Delete "${mockup.name}"?`,
        message: 'Its comments will be lost too. This cannot be undone.',
        confirmLabel: 'Delete mockup',
        danger: true,
    });
    if (!confirmed) return false;
    await api.delete(`/mockups/${mockup.id}`);
    return true;
}
