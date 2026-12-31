import { type Context, Hono } from 'hono';
import { uploadPaths } from '../../shared/api/paths.ts';
import {
    createProjectRequestSchema,
    mockupDetailSchema,
    mockupSchema,
    mockupVersionsSchema,
    NAME_MAX_LENGTH,
    projectDetailSchema,
    projectSchema,
    projectsSchema,
    updateMockupRequestSchema,
    updateProjectRequestSchema,
} from '../../shared/api/projects.ts';
import { reviewerSummariesSchema } from '../../shared/api/reviews.ts';
import { randomToken } from '../auth/crypto.ts';
import { signedInUser } from '../auth/session.ts';
import {
    deleteEarlierVersion,
    deleteMockup,
    findMockup,
    insertMockup,
    insertVersion,
    listEarlierVersions,
    listMockups,
    type MockupWithVersion,
    referencedFileHashes,
    updateMockup,
} from '../db/mockups.ts';
import {
    deleteProject,
    findProject,
    insertProject,
    listProjects,
    updateProject,
} from '../db/projects.ts';
import {
    countThreadsByViewer,
    lastCommentId,
    lastCommentsByViewer,
    threadActivity,
} from '../db/threads.ts';
import { listViewers } from '../db/viewers.ts';
import {
    apiError,
    defineHandler,
    idParam,
    notFound,
    parseJson,
    parseVersionNumber,
} from '../http.ts';
import { canManage } from '../mockups/access.ts';
import { deleteUnreferencedFiles, storeMockupFile } from '../mockups/files.ts';
import { toMockup, toMockupVersion, toProject } from '../mockups/present.ts';
import {
    createUploadReader,
    truncate,
    versionConfirmation,
    versionUploadError,
} from '../mockups/upload.ts';
import type { Hub } from '../review/hub.ts';
import { toReviewerSummaries } from '../review/present.ts';
import type { AppDeps, AppEnv } from '../types.ts';

const mockupHandler = defineHandler({ param: idParam, response: mockupSchema });

export function projectRoutes({ db, config, hub }: AppDeps & { hub: Hub }) {
    /**
     * The project, if it exists and the signed-in user manages it (404 otherwise). Anonymous
     * requests answer 401 before anything is looked up.
     */
    function managedProject(c: Context<AppEnv>, id: string) {
        const user = signedInUser(c);
        const row = findProject(db, id);
        if (!row || !canManage(user, row.project.ownerId)) throw notFound();
        return row;
    }

    /** The mockup with its project, if the signed-in user manages it (404 otherwise). */
    function managedMockup(c: Context<AppEnv>, id: string) {
        signedInUser(c);
        const row = findMockup(db, id);
        if (!row) throw notFound();
        return { ...row, project: managedProject(c, row.mockup.projectId) };
    }

    /** Feedback on the current versions of the given mockups, looked up per mockup. */
    function activityOf(rows: MockupWithVersion[]) {
        const versionIds = rows.map((row) => row.version.id);
        const threadsOf = threadActivity(db, versionIds);
        return ({ version }: MockupWithVersion) => threadsOf(version.id);
    }

    /** A mockup as the API shows it, with the feedback on its current version. */
    const presentMockup = (row: ReturnType<typeof managedMockup>) =>
        toMockup(config, row, row.project, activityOf([row])(row));

    const cleanUpFiles = () =>
        deleteUnreferencedFiles(config.dataDir, () => referencedFileHashes(db));

    const upload = createUploadReader(config.maxUploadBytes);

    return new Hono<AppEnv>()
        .get(
            '/projects',
            defineHandler({ response: projectsSchema })((c) => {
                const user = signedInUser(c);
                const rows = listProjects(db, user.role === 'admin' ? undefined : user.id);
                return rows.map(toProject);
            }),
        )
        .post(
            '/projects',
            defineHandler({ json: createProjectRequestSchema, response: projectSchema })(
                (c, { json: input }) => {
                    const id = insertProject(db, { ownerId: signedInUser(c).id, ...input });
                    c.status(201);
                    return toProject(managedProject(c, id));
                },
            ),
        )
        .get(
            '/projects/:id',
            defineHandler({ param: idParam, response: projectDetailSchema })((c, { param }) => {
                const row = managedProject(c, param.id);
                const rows = listMockups(db, row.project.id);
                const activity = activityOf(rows);
                return {
                    ...toProject(row),
                    mockups: rows.map((m) => toMockup(config, m, row, activity(m))),
                };
            }),
        )
        .patch(
            '/projects/:id',
            defineHandler({ param: idParam, response: projectSchema })(async (c, { param }) => {
                const row = managedProject(c, param.id);
                updateProject(db, row.project.id, await parseJson(c, updateProjectRequestSchema));
                return toProject(managedProject(c, row.project.id));
            }),
        )
        .delete('/projects/:id', async (c) => {
            const row = managedProject(c, c.req.param('id'));
            const mockups = listMockups(db, row.project.id);
            deleteProject(db, row.project.id);
            for (const { version } of mockups) hub.close(version.id);
            await cleanUpFiles();
            return c.body(null, 204);
        })
        .post(
            uploadPaths.mockup(':id'),
            upload.guard(managedProject),
            mockupHandler(async (c, { param }) => {
                const row = managedProject(c, param.id);
                const { fields, bytes, fileInfo } = await upload.read(c);
                const id = await storeMockupFile(config.dataDir, bytes, (sha256) =>
                    insertMockup(
                        db,
                        {
                            projectId: row.project.id,
                            name: uploadName(fields.name, fileInfo.originalFilename),
                            shareToken: randomToken(),
                            createdBy: signedInUser(c).id,
                        },
                        { sha256, ...fileInfo },
                    ),
                );
                c.status(201);
                return presentMockup(managedMockup(c, id));
            }),
        )
        .post(
            uploadPaths.version(':id'),
            upload.guard(managedMockup),
            mockupHandler(async (c, { param }) => {
                // Same link and viewers; the new version starts without threads.
                const { mockup } = managedMockup(c, param.id);
                // Before receiving the file, then again when storing it (insertVersion).
                if (mockup.archivedAt) throw versionUploadError('archived');
                const { fields, bytes, fileInfo } = await upload.read(c);
                const expected = versionConfirmation(fields);
                const result = await storeMockupFile(config.dataDir, bytes, (sha256) =>
                    insertVersion(db, mockup.id, expected, {
                        sha256,
                        ...fileInfo,
                        uploadedBy: signedInUser(c).id,
                    }),
                );
                if (typeof result === 'string') {
                    if (result !== 'same_file') await cleanUpFiles();
                    throw versionUploadError(result);
                }
                // Review spaces of the previous version reconnect and learn it changed.
                hub.close(result.previousVersionId);
                c.status(201);
                return presentMockup(managedMockup(c, mockup.id));
            }),
        )
        .get(
            uploadPaths.version(':id'),
            defineHandler({ param: idParam, response: mockupVersionsSchema })((c, { param }) => {
                return listEarlierVersions(db, managedMockup(c, param.id)).map(toMockupVersion);
            }),
        )
        .delete(`${uploadPaths.version(':id')}/:number`, async (c) => {
            // Also on archived mockups: removing a file is not a review change.
            const { mockup, version } = managedMockup(c, c.req.param('id'));
            const number = parseVersionNumber(c.req.param('number'));
            if (number === undefined) throw notFound();
            const result = deleteEarlierVersion(db, mockup.id, number);
            if (result === 'not_found') throw notFound();
            if (result === 'current') {
                throw apiError(
                    409,
                    'current_version',
                    'The current version cannot be deleted. Upload a new version first.',
                );
            }
            // Review spaces comparing with it close the comparison at once.
            hub.publish(version.id, { type: 'version-deleted', number });
            await cleanUpFiles();
            return c.body(null, 204);
        })
        .get(
            '/mockups/:id',
            defineHandler({ param: idParam, response: mockupDetailSchema })((c, { param }) => {
                const row = managedMockup(c, param.id);
                return {
                    ...presentMockup(row),
                    lastCommentId: lastCommentId(db, row.version.id),
                };
            }),
        )
        .patch(
            '/mockups/:id',
            mockupHandler(async (c, { param }) => {
                const { mockup, version } = managedMockup(c, param.id);
                const { archived, ...changes } = await parseJson(c, updateMockupRequestSchema);
                updateMockup(db, mockup.id, {
                    ...changes,
                    // Archiving again keeps the date the work was first concluded.
                    ...(archived !== undefined && {
                        archivedAt: archived ? (mockup.archivedAt ?? new Date()) : null,
                    }),
                });
                // Open review spaces stop or resume accepting changes at once.
                if (archived !== undefined && archived !== !!mockup.archivedAt) {
                    hub.publish(version.id, { type: 'archived', archived });
                }
                return presentMockup(managedMockup(c, mockup.id));
            }),
        )
        .post(
            '/mockups/:id/share/regenerate',
            mockupHandler((c, { param }) => {
                const { mockup, version } = managedMockup(c, param.id);
                updateMockup(db, mockup.id, { shareToken: randomToken() });
                // The old link stops at once, also for review spaces left open.
                hub.close(version.id);
                return presentMockup(managedMockup(c, mockup.id));
            }),
        )
        .get(
            '/mockups/:id/reviewers',
            defineHandler({ param: idParam, response: reviewerSummariesSchema })((c, { param }) => {
                const { mockup, version } = managedMockup(c, param.id);
                return toReviewerSummaries(
                    listViewers(db, mockup.id),
                    countThreadsByViewer(db, version.id),
                    lastCommentsByViewer(db, version.id),
                );
            }),
        )
        .delete('/mockups/:id', async (c) => {
            const { mockup, version } = managedMockup(c, c.req.param('id'));
            deleteMockup(db, mockup.id);
            hub.close(version.id);
            await cleanUpFiles();
            return c.body(null, 204);
        });
}

function uploadName(name: unknown, filename: string) {
    const chosen = typeof name === 'string' && name.trim();
    return truncate(
        chosen || filename.replace(/\.html?$/i, '') || 'Untitled mockup',
        NAME_MAX_LENGTH,
    );
}
