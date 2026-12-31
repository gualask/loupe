import { z } from 'zod';
import { MOCKUP_PERMISSIONS } from '../mockup-permissions.ts';
import { webUrlSchema } from './http.ts';
import { authorSchema } from './reviews.ts';
import { updateSchema } from './update.ts';
import { decimalInteger, versionNumberSchema, versionTextSchema } from './versions.ts';

/** Longest name of a project or mockup, also set on the inputs. */
export const NAME_MAX_LENGTH = 120;
export const DESCRIPTION_MAX_LENGTH = 500;

const nameSchema = z
    .string()
    .trim()
    .min(1, 'Required')
    .max(NAME_MAX_LENGTH, `At most ${NAME_MAX_LENGTH} characters`);
const descriptionSchema = z.string().trim().max(DESCRIPTION_MAX_LENGTH);

export const createProjectRequestSchema = z.object({
    name: nameSchema,
    description: descriptionSchema.default(''),
});

export const updateProjectRequestSchema = updateSchema({
    name: nameSchema,
    description: descriptionSchema,
});

export const updateMockupRequestSchema = updateSchema({
    name: nameSchema,
    archived: z.boolean(),
});

const count = z.int().nonnegative();
const permissions = z.record(z.enum(MOCKUP_PERMISSIONS), z.boolean());

/** Counts on the current version, or summed over a project's current versions. */
const threadTotals = z.object({
    openThreads: count,
    resolvedThreads: count,
    /** Open threads whose latest comment is a reviewer's: they wait for an editor. */
    awaitingThreads: count,
});
export type ThreadTotals = z.infer<typeof threadTotals>;

export const projectSchema = z.object({
    id: z.string().min(1),
    name: z.string(),
    description: z.string(),
    owner: z.object({ id: z.string().min(1), displayName: z.string() }),
    mockupCount: count,
    activity: threadTotals,
    createdAt: z.iso.datetime(),
    /** Latest of its creation, a version upload and a comment in any of its mockups. */
    updatedAt: z.iso.datetime(),
});
export type Project = z.infer<typeof projectSchema>;
export const projectsSchema = projectSchema.array();

const mockupVersionSchema = z.object({
    number: versionNumberSchema,
    originalFilename: z.string(),
    sizeBytes: count,
    /** External URLs referenced by the file; empty when it is self-contained. */
    externalRefs: z.string().array(),
    createdAt: z.iso.datetime(),
});
export type MockupVersion = z.infer<typeof mockupVersionSchema>;
export const mockupVersionsSchema = mockupVersionSchema.array();

export const mockupSchema = z.object({
    id: z.string().min(1),
    /** The project it belongs to, with its owner, for breadcrumbs. */
    project: projectSchema.pick({ id: true, name: true, owner: true }),
    name: z.string(),
    shareUrl: webUrlSchema,
    /** When the work on it was concluded; archived mockups accept no review changes. */
    archivedAt: z.iso.datetime().nullable(),
    version: mockupVersionSchema,
    activity: threadTotals.extend({ lastActivityAt: z.iso.datetime().nullable() }),
    permissions,
    createdAt: z.iso.datetime(),
});
export type Mockup = z.infer<typeof mockupSchema>;

/** The latest visible comment identifies replies even when the thread count stays the same. */
export const mockupDetailSchema = mockupSchema.extend({ lastCommentId: z.uuid().nullable() });
export type MockupDetail = z.infer<typeof mockupDetailSchema>;

/** Multipart fields accompanying a new version's file. */
export const versionUploadSchema = z.object({
    expectedVersion: versionTextSchema,
    expectedThreads: decimalInteger.pipe(count),
    expectedLastCommentId: z.union([z.uuid(), z.literal('')]).transform((id) => id || null),
});

export type VersionUpload = z.infer<typeof versionUploadSchema>;

export function threadCount({ openThreads, resolvedThreads }: ThreadTotals) {
    return openThreads + resolvedThreads;
}

export function versionUploadFields({ version, activity, lastCommentId }: MockupDetail) {
    return {
        expectedVersion: String(version.number),
        expectedThreads: String(threadCount(activity)),
        expectedLastCommentId: lastCommentId ?? '',
    } satisfies z.input<typeof versionUploadSchema>;
}

export const projectDetailSchema = projectSchema.extend({ mockups: mockupSchema.array() });

/** An earlier version of a shared mockup, shown read-only for comparison. */
const sharedVersionSchema = mockupVersionSchema
    .pick({ number: true, createdAt: true })
    .extend({ contentUrl: z.string().min(1) });
export type SharedVersion = z.infer<typeof sharedVersionSchema>;

/** What a share link exposes before anything else is loaded. */
export const sharedMockupSchema = z.object({
    mockupId: z.string().min(1),
    name: z.string(),
    archived: z.boolean(),
    version: versionNumberSchema,
    contentUrl: z.string().min(1),
    permissions,
    /** Earlier versions still stored, the latest first: they can be shown beside the current. */
    earlierVersions: sharedVersionSchema.array(),
    /** An editor who manages the mockup, the viewer owning the viewer key, or null. */
    me: authorSchema.nullable(),
    /** Whether `me` may resolve threads and delete any comment. */
    canModerate: z.boolean(),
});
export type SharedMockup = z.infer<typeof sharedMockupSchema>;
