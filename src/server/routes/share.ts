import { readFile, stat } from 'node:fs/promises';
import { type Context, Hono } from 'hono';
import { accepts } from 'hono/accepts';
import { contentPath, sharePath } from '../../shared/api/paths.ts';
import { sharedMockupSchema } from '../../shared/api/projects.ts';
import { sha256 } from '../auth/crypto.ts';
import { findVersion, listEarlierVersions, type MockupVersionRow } from '../db/mockups.ts';
import { apiError, defineHandler, parseVersionNumber } from '../http.ts';
import { injectBridge, mockupHeaders } from '../mockups/document.ts';
import { createDocumentCache } from '../mockups/document-cache.ts';
import { readMockupFile } from '../mockups/files.ts';
import { shareActor, sharedMockup } from '../review/context.ts';
import type { AppDeps, AppEnv } from '../types.ts';

/** Share-link metadata, mounted under /api/s. */
export function shareApiRoutes({ db, config }: AppDeps) {
    return new Hono<AppEnv>().get(
        '/:token',
        defineHandler({ response: sharedMockupSchema })((c) => {
            const row = sharedMockup(db, c);
            const actor = shareActor(db, c, row);
            const base = sharePath(row.mockup.shareToken);
            return {
                mockupId: row.mockup.id,
                name: row.mockup.name,
                archived: row.mockup.archivedAt !== null,
                version: row.version.number,
                contentUrl: contentPath(base),
                permissions: config.mockupPermissions,
                earlierVersions: listEarlierVersions(db, row).map((version) => ({
                    number: version.number,
                    createdAt: version.createdAt.toISOString(),
                    contentUrl: contentPath(`${base}/versions/${version.number}`),
                })),
                me: actor?.author ?? null,
                canModerate: actor?.kind === 'editor',
            };
        }),
    );
}

// Room for several large mockups, or many small ones, in their plain and compressed forms.
const DOCUMENT_CACHE_BYTES = 64 * 1024 * 1024;

/** Whether an If-None-Match header names the ETag, in its weak or strong form. */
function matchesEtag(ifNoneMatch: string | undefined, etag: string) {
    const tag = (value: string) => value.trim().replace(/^W\//, '');
    return !!ifNoneMatch?.split(',').some((value) => tag(value) === tag(etag));
}

/**
 * The built bridge script and its hash, read again only when the file changes, so the watch
 * build is picked up in development. Empty without a file (tests) or when it cannot be read.
 */
function bridgeLoader(file: string | undefined) {
    let cached = { mtimeMs: Number.NaN, script: '', hash: sha256('') };
    return async () => {
        if (!file) return cached;
        const mtimeMs = await stat(file).then(
            (s) => s.mtimeMs,
            () => -1,
        );
        if (mtimeMs !== cached.mtimeMs) {
            const script = mtimeMs < 0 ? '' : await readFile(file, 'utf8').catch(() => '');
            cached = { mtimeMs, script, hash: sha256(script) };
        }
        return cached;
    };
}

/**
 * Keeps a mockup document inside a frame, which only the app can be (frame-ancestors). Opened as
 * a page of its own it would have no app policy around it, and its script could take what a
 * viewer typed to another site by navigating there: such a request is sent to the review space
 * instead. Browsers say what a request is for (Sec-Fetch-Dest) only to https and localhost;
 * a request that does not say is served.
 */
function refuseOutsideFrame(c: Context<AppEnv>) {
    const destination = c.req.header('Sec-Fetch-Dest');
    if (destination === undefined || destination === 'iframe') return undefined;
    if (destination === 'document') return c.redirect(sharePath(c.req.param('token') ?? ''));
    throw apiError(403, 'forbidden', 'A mockup opens only inside its review space.');
}

/** The sandboxed mockup document, mounted under /s. */
export function shareContentRoutes(deps: AppDeps & { bridgeFile?: string }) {
    const loadBridge = bridgeLoader(deps.bridgeFile);
    const documents = createDocumentCache(DOCUMENT_CACHE_BYTES);
    /** Sends a version's document, prepared once with the bridge inlined. */
    async function serve(c: Context<AppEnv>, version: MockupVersionRow) {
        const refused = refuseOutsideFrame(c);
        if (refused) return refused;
        const bridge = await loadBridge();
        // The stored file is addressed by its hash; the bridge changes only with Loupe itself.
        // Weak, as the same tag names the plain and the compressed document.
        const key = `${version.sha256}-${bridge.hash}`;
        const etag = `W/"${key}"`;
        const headers = { ...mockupHeaders(deps.config), ETag: etag, Vary: 'Accept-Encoding' };
        if (matchesEtag(c.req.header('If-None-Match'), etag)) return c.body(null, 304, headers);
        const document = await documents.get(key, async () =>
            injectBridge(await readMockupFile(deps.config.dataDir, version.sha256), bridge.script),
        );
        const encoding = accepts(c, {
            header: 'Accept-Encoding',
            supports: ['gzip'],
            default: 'identity',
        });
        if (encoding === 'gzip') {
            return c.body(document.gzip, 200, { ...headers, 'Content-Encoding': 'gzip' });
        }
        return c.body(document.body, 200, headers);
    }

    // Access is checked on every request: the browser revalidates its copy (no-cache), so a
    // regenerated link stops serving it.
    return new Hono<AppEnv>()
        .get(contentPath('/:token'), (c) => serve(c, sharedMockup(deps.db, c).version))
        .get(contentPath('/:token/versions/:number'), (c) => {
            const { mockup } = sharedMockup(deps.db, c);
            const number = parseVersionNumber(c.req.param('number'));
            const version =
                number === undefined ? undefined : findVersion(deps.db, mockup.id, number);
            if (!version) throw apiError(404, 'not_found', 'This version is not available.');
            return serve(c, version);
        });
}
