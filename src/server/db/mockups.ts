import { and, count, desc, eq, ne } from 'drizzle-orm';
import type { VersionUpload } from '../../shared/api/projects.ts';
import { nextVersionNumber } from '../../shared/api/versions.ts';
import type { Db } from './client.ts';
import { mockups, mockupVersions, projects, threads } from './schema.ts';
import { lastCommentId } from './threads.ts';

export type MockupRow = typeof mockups.$inferSelect;
export type MockupVersionRow = typeof mockupVersions.$inferSelect;

/** A mockup with its current version. */
export type MockupWithVersion = { mockup: MockupRow; version: MockupVersionRow };

const withCurrentVersion = (db: Db) =>
    db
        .select({ mockup: mockups, version: mockupVersions })
        .from(mockups)
        .innerJoin(mockupVersions, eq(mockupVersions.id, mockups.currentVersionId));

export function listMockups(db: Db, projectId: string) {
    return withCurrentVersion(db)
        .where(eq(mockups.projectId, projectId))
        .orderBy(desc(mockups.createdAt))
        .all();
}

export function findMockup(db: Db, id: string) {
    return withCurrentVersion(db).where(eq(mockups.id, id)).get();
}

export function findMockupByShareToken(db: Db, shareToken: string) {
    return db
        .select({ mockup: mockups, version: mockupVersions, ownerId: projects.ownerId })
        .from(mockups)
        .innerJoin(mockupVersions, eq(mockupVersions.id, mockups.currentVersionId))
        .innerJoin(projects, eq(projects.id, mockups.projectId))
        .where(eq(mockups.shareToken, shareToken))
        .get();
}

/**
 * The share token of the mockup whose current version this is; undefined for an earlier version
 * or a deleted mockup.
 */
export function findShareTokenOfCurrentVersion(db: Db, versionId: string) {
    return db
        .select({ shareToken: mockups.shareToken })
        .from(mockupVersions)
        .innerJoin(mockups, eq(mockups.id, mockupVersions.mockupId))
        .where(and(eq(mockupVersions.id, versionId), eq(mockups.currentVersionId, versionId)))
        .get()?.shareToken;
}

/** Creates a mockup together with its first version. */
export function insertMockup(
    db: Db,
    mockup: { projectId: string; name: string; shareToken: string; createdBy: string },
    version: Pick<MockupVersionRow, 'sha256' | 'sizeBytes' | 'originalFilename' | 'externalRefs'>,
) {
    const mockupId = crypto.randomUUID();
    const versionId = crypto.randomUUID();
    db.transaction((tx) => {
        tx.insert(mockups)
            .values({ id: mockupId, ...mockup })
            .run();
        tx.insert(mockupVersions)
            .values({
                id: versionId,
                mockupId,
                number: 1,
                uploadedBy: mockup.createdBy,
                ...version,
            })
            .run();
        tx.update(mockups)
            .set({ currentVersionId: versionId })
            .where(eq(mockups.id, mockupId))
            .run();
    });
    return mockupId;
}

export function findVersion(db: Db, mockupId: string, number: number) {
    return db
        .select()
        .from(mockupVersions)
        .where(and(eq(mockupVersions.mockupId, mockupId), eq(mockupVersions.number, number)))
        .get();
}

/** The versions of a mockup before its current one, the latest first. */
export function listEarlierVersions(db: Db, { mockup, version }: MockupWithVersion) {
    return db
        .select()
        .from(mockupVersions)
        .where(and(eq(mockupVersions.mockupId, mockup.id), ne(mockupVersions.id, version.id)))
        .orderBy(desc(mockupVersions.number))
        .all();
}

/**
 * Deletes a version with its threads, unless it is the mockup's current one. Numbers are never
 * reused: the next upload still follows the latest number.
 */
export function deleteEarlierVersion(db: Db, mockupId: string, number: number) {
    return db.transaction((tx) => {
        const row = tx
            .select({ id: mockupVersions.id, currentVersionId: mockups.currentVersionId })
            .from(mockupVersions)
            .innerJoin(mockups, eq(mockups.id, mockupVersions.mockupId))
            .where(and(eq(mockupVersions.mockupId, mockupId), eq(mockupVersions.number, number)))
            .get();
        if (!row) return 'not_found';
        if (row.id === row.currentVersionId) return 'current';
        tx.delete(mockupVersions).where(eq(mockupVersions.id, row.id)).run();
        return 'deleted';
    });
}

/**
 * Check what the editor agreed to hide in the transaction that publishes the file. The
 * current version or its feedback may have changed during confirmation or file transfer.
 */
export function insertVersion(
    db: Db,
    mockupId: string,
    confirmation: VersionUpload,
    version: Pick<
        MockupVersionRow,
        'sha256' | 'sizeBytes' | 'originalFilename' | 'externalRefs' | 'uploadedBy'
    >,
) {
    const versionId = crypto.randomUUID();
    return db.transaction((tx) => {
        const current = currentVersion(tx, mockupId);
        if (!current) return 'not_found';
        if (current.archivedAt) return 'archived';
        if (current.number !== confirmation.expectedVersion) return 'stale_upload';
        if (!feedbackMatches(tx, current.id, confirmation)) return 'stale_upload';
        if (current.sha256 === version.sha256) return 'same_file';
        tx.insert(mockupVersions)
            .values({
                id: versionId,
                mockupId,
                number: nextVersionNumber(current.number),
                ...version,
            })
            .run();
        tx.update(mockups)
            .set({ currentVersionId: versionId })
            .where(eq(mockups.id, mockupId))
            .run();
        return { previousVersionId: current.id };
    });
}

function currentVersion(tx: Pick<Db, 'select'>, mockupId: string) {
    return tx
        .select({
            id: mockupVersions.id,
            number: mockupVersions.number,
            sha256: mockupVersions.sha256,
            archivedAt: mockups.archivedAt,
        })
        .from(mockups)
        .innerJoin(mockupVersions, eq(mockupVersions.id, mockups.currentVersionId))
        .where(eq(mockups.id, mockupId))
        .get();
}

function feedbackMatches(tx: Pick<Db, 'select'>, versionId: string, confirmation: VersionUpload) {
    const total = tx
        .select({ n: count() })
        .from(threads)
        .where(eq(threads.versionId, versionId))
        .get();
    return (
        total?.n === confirmation.expectedThreads &&
        lastCommentId(tx, versionId) === confirmation.expectedLastCommentId
    );
}

export function updateMockup(
    db: Db,
    id: string,
    changes: Partial<Pick<MockupRow, 'name' | 'shareToken' | 'archivedAt'>>,
) {
    db.update(mockups).set(changes).where(eq(mockups.id, id)).run();
}

export function deleteMockup(db: Db, id: string) {
    db.delete(mockups).where(eq(mockups.id, id)).run();
}

/** SHA-256 of every stored file still referenced by a version. */
export function referencedFileHashes(db: Db) {
    return new Set(
        db
            .selectDistinct({ sha256: mockupVersions.sha256 })
            .from(mockupVersions)
            .all()
            .map((r) => r.sha256),
    );
}
