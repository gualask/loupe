import { existsSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { Project } from '../../shared/api/projects.ts';
import { awaitsReply, type Thread } from '../../shared/api/reviews.ts';
import { MOCKUP_PERMISSIONS, mockupPermissionVariable } from '../../shared/mockup-permissions.ts';
import { ALLOWED, BLOCKED, PIN_ANCHOR } from '../../shared/test-fixtures.ts';
import {
    createSharedMockup,
    createTestApp,
    htmlFile,
    inviteEditor,
    later,
    newThread,
    setUpAdmin,
    tokenFromUrl,
} from '../test-utils.ts';

const MOCKUP = `<!doctype html>
<html><head><title>Checkout</title>
<link rel="stylesheet" href="https://cdn.example.com/kit.css"></head>
<body><button onclick="pay()">Pay</button></body></html>`;

const checkoutFile = () => htmlFile(MOCKUP, 'checkout.html');

const editorWithMockup = () => createSharedMockup(checkoutFile());

describe('projects', () => {
    it('creates and lists projects per owner, all of them for admins', async () => {
        const t = createTestApp();
        const admin = await setUpAdmin(t);
        const { editor: eddie } = await inviteEditor(t, admin, 'eddie');
        const { editor: fran } = await inviteEditor(t, admin, 'fran');

        const created = await eddie.post('/api/projects', { name: ' Shop ', description: 'Q4' });
        expect(created.status).toBe(201);
        expect(created.body).toEqual({
            id: expect.any(String),
            name: 'Shop',
            description: 'Q4',
            owner: { id: expect.any(String), displayName: 'Eddie' },
            mockupCount: 0,
            activity: { openThreads: 0, resolvedThreads: 0, awaitingThreads: 0 },
            createdAt: expect.any(String),
            updatedAt: created.body.createdAt,
        });

        expect((await eddie.get('/api/projects')).body).toHaveLength(1);
        expect((await fran.get('/api/projects')).body).toEqual([]);
        expect((await admin.get('/api/projects')).body).toHaveLength(1);
        expect((await fran.get(`/api/projects/${created.body.id}`)).status).toBe(404);
        expect((await t.client().get('/api/projects')).status).toBe(401);
    });

    it('renames and deletes a project', async () => {
        const { editor, project } = await editorWithMockup();
        await editor.patch(`/api/projects/${project.id}`, { description: 'Q4' });
        const renamed = await editor.patch(`/api/projects/${project.id}`, { name: 'Store' });
        expect(renamed.body).toMatchObject({ name: 'Store', description: 'Q4', mockupCount: 1 });
        const empty = await editor.patch(`/api/projects/${project.id}`, {});
        expect(empty).toMatchObject({ status: 400, body: { error: 'invalid_request' } });
        expect((await editor.delete(`/api/projects/${project.id}`)).status).toBe(204);
        expect((await editor.get('/api/projects')).body).toEqual([]);
    });

    it('sums the threads of current versions and lists the latest updated first', async () => {
        const { editor, project, mockup, base, viewer, uploadVersion } = await editorWithMockup();
        await later();
        const quiet = await editor.post('/api/projects', { name: 'Quiet' });
        const listed = async () =>
            (await editor.get('/api/projects')).body.map((p: Project) => [
                p.id,
                p.activity,
                p.updatedAt,
            ]);
        const none = { openThreads: 0, resolvedThreads: 0, awaitingThreads: 0 };
        expect(await listed()).toEqual([
            [quiet.body.id, none, quiet.body.createdAt],
            [project.id, none, mockup.version.createdAt],
        ]);

        await later();
        const { client } = await viewer('Alice');
        const thread = (body: string) => client.post(`${base}/threads`, newThread(body));
        const first = await thread('Looks good');
        await editor.patch(`${base}/threads/${first.body.id}`, { status: 'resolved' });
        const second = await thread('Larger buttons');
        const commentedAt = second.body.comments[0].createdAt;
        expect(await listed()).toEqual([
            [project.id, { openThreads: 1, resolvedThreads: 1, awaitingThreads: 1 }, commentedAt],
            [quiet.body.id, none, quiet.body.createdAt],
        ]);

        await later();
        await uploadVersion();
        const detail = (await editor.get(`/api/projects/${project.id}`)).body;
        expect(detail).toMatchObject({
            mockupCount: 1,
            activity: none,
            updatedAt: detail.mockups[0].version.createdAt,
        });
    });
});

describe('mockups', () => {
    it('stores the file and reports external references', async () => {
        const { t, project, mockup } = await editorWithMockup();
        expect(mockup).toEqual({
            id: expect.any(String),
            project: {
                id: project.id,
                name: 'Shop',
                owner: { id: project.owner.id, displayName: 'Eddie' },
            },
            name: 'checkout',
            shareUrl: expect.stringMatching(/^http:\/\/loupe\.test\/s\/[\w-]{43}$/),
            archivedAt: null,
            version: {
                number: 1,
                originalFilename: 'checkout.html',
                sizeBytes: new TextEncoder().encode(MOCKUP).byteLength,
                externalRefs: ['https://cdn.example.com/kit.css'],
                createdAt: expect.any(String),
            },
            activity: {
                openThreads: 0,
                resolvedThreads: 0,
                awaitingThreads: 0,
                lastActivityAt: null,
            },
            permissions: BLOCKED,
            createdAt: expect.any(String),
        });
        expect(readdirSync(path.join(t.config.dataDir, 'mockups'))).toHaveLength(1);
    });

    it('renames a mockup', async () => {
        const { editor, mockup } = await editorWithMockup();
        const renamed = await editor.patch(`/api/mockups/${mockup.id}`, { name: ' Checkout v2 ' });
        expect(renamed.body).toEqual({ ...mockup, name: 'Checkout v2' });
        const blank = await editor.patch(`/api/mockups/${mockup.id}`, { name: ' ' });
        expect(blank).toMatchObject({ status: 400, body: { error: 'invalid_request' } });
        const empty = await editor.patch(`/api/mockups/${mockup.id}`, {});
        expect(empty).toMatchObject({ status: 400, body: { error: 'invalid_request' } });
    });

    it('archives a mockup, keeping the date of the first archiving', async () => {
        const { t, editor, mockup } = await editorWithMockup();
        const archive = (archived: boolean) =>
            editor.patch(`/api/mockups/${mockup.id}`, { archived });
        const shared = async () =>
            (await t.client().get(`/api/s/${tokenFromUrl(mockup.shareUrl)}`)).body.archived;

        const archived = await archive(true);
        expect(archived).toMatchObject({ status: 200 });
        expect(archived.body).toEqual({ ...mockup, archivedAt: expect.any(String) });
        expect(await shared()).toBe(true);
        expect((await archive(true)).body.archivedAt).toBe(archived.body.archivedAt);

        expect((await archive(false)).body).toEqual(mockup);
        expect(await shared()).toBe(false);
    });

    it('rejects files that are not HTML', async () => {
        const { editor, project } = await editorWithMockup();
        const res = await editor.post(
            `/api/projects/${project.id}/mockups`,
            htmlFile('just some text', 'notes.html'),
        );
        expect(res).toMatchObject({ status: 400, body: { error: 'not_html' } });
    });

    it('accepts files larger than the JSON limit for both multipart routes', async () => {
        const html = `<html><body>${'x'.repeat(64 * 1024)}</body></html>`;
        const { mockup, uploadVersion } = await createSharedMockup(htmlFile(html, 'first.html'));
        expect(mockup.version).toMatchObject({ number: 1, sizeBytes: html.length });
        const next = await uploadVersion(html.replace('x', 'y'));
        expect(next.version).toMatchObject({ number: 2, sizeBytes: html.length });
        expect(next.shareUrl).toBe(mockup.shareUrl);
    });

    it('rejects files over the upload limit', async () => {
        const { editor, project } = await editorWithMockup();
        const big = `<html><body>${'x'.repeat(1024 * 1024)}</body></html>`;
        const res = await editor.post(
            `/api/projects/${project.id}/mockups`,
            htmlFile(big, 'checkout.html'),
        );
        expect(res).toMatchObject({ status: 413, body: { error: 'file_too_large' } });
    });

    it('accepts a name from API clients on the first upload without renaming the file', async () => {
        const { editor, project } = await editorWithMockup();
        const form = checkoutFile();
        form.set('name', '  Payment form  ');
        const response = await editor.post(`/api/projects/${project.id}/mockups`, form);
        expect(response).toMatchObject({
            status: 201,
            body: {
                name: 'Payment form',
                version: { number: 1, originalFilename: 'checkout.html' },
            },
        });
        expect((await editor.get(`/api/mockups/${response.body.id}`)).body).toMatchObject(
            response.body,
        );
    });

    it('keeps the first 255 characters of a file name', async () => {
        const { editor, project } = await editorWithMockup();
        const res = await editor.post(
            `/api/projects/${project.id}/mockups`,
            htmlFile(MOCKUP, `${'a'.repeat(300)}.html`),
        );
        expect(res.status).toBe(201);
        expect(res.body.version.originalFilename).toBe('a'.repeat(255));
        expect(res.body.name).toBe('a'.repeat(120));
    });

    it('cuts names without splitting a character in two', async () => {
        const { editor, project } = await editorWithMockup();
        const res = await editor.post(
            `/api/projects/${project.id}/mockups`,
            htmlFile(MOCKUP, `${'a'.repeat(119)}😀${'b'.repeat(133)}😀.html`),
        );
        expect(res.status).toBe(201);
        expect(res.body.name).toBe('a'.repeat(119));
        expect(res.body.version.originalFilename).toBe(`${'a'.repeat(119)}😀${'b'.repeat(133)}`);
    });

    it('deletes the stored file with the last mockup using it', async () => {
        const { t, editor, mockup } = await editorWithMockup();
        expect((await editor.delete(`/api/mockups/${mockup.id}`)).status).toBe(204);
        expect(readdirSync(path.join(t.config.dataDir, 'mockups'))).toEqual([]);
        expect(existsSync(t.config.dataDir)).toBe(true);
    });
});

describe('share links', () => {
    it('serves the mockup sandboxed, with the bridge first in <head>', async () => {
        const { t, mockup } = await editorWithMockup();
        const res = await t.client().get(`/s/${tokenFromUrl(mockup.shareUrl)}/content`);

        expect(res.status).toBe(200);
        expect(res.headers.get('content-security-policy')).toBe(
            "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' data: blob:; " +
                "style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; " +
                "media-src data: blob:; connect-src 'none'; form-action 'none'; " +
                "frame-ancestors 'self' http://loupe.test",
        );
        expect(res.headers.get('permissions-policy')).toBe('clipboard-write=()');
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
        expect(res.body).toContain(
            '<head><script>window.loupeBridge = "<\\/script>";</script><title>Checkout</title>',
        );
    });

    it('serves the document to frames only, sending a page opened on its own to the review space', async () => {
        const { t, mockup, uploadVersion } = await editorWithMockup();
        await uploadVersion();
        const token = tokenFromUrl(mockup.shareUrl);
        const open = (path: string, destination: string) =>
            t.app.request(path, { headers: { 'sec-fetch-dest': destination } });

        for (const path of [`/s/${token}/content`, `/s/${token}/versions/1/content`]) {
            expect((await open(path, 'iframe')).status).toBe(200);
            const page = await open(path, 'document');
            expect(page.status).toBe(302);
            expect(page.headers.get('location')).toBe(`/s/${token}`);
            expect(await page.text()).toBe('');
            const fetched = await open(path, 'empty');
            expect(fetched.status).toBe(403);
            expect(await fetched.json()).toEqual({
                error: 'forbidden',
                message: 'A mockup opens only inside its review space.',
            });
        }
    });

    it('opens the sandbox as far as the server allows, and says so to the app', async () => {
        const env = Object.fromEntries(
            MOCKUP_PERMISSIONS.map((name) => [mockupPermissionVariable(name), 'allow']),
        );
        const { t, mockup } = await createSharedMockup(checkoutFile(), env);
        const token = tokenFromUrl(mockup.shareUrl);
        const res = await t.client().get(`/s/${token}/content`);

        expect(res.headers.get('content-security-policy')).toBe(
            "sandbox allow-scripts allow-forms allow-modals allow-downloads; default-src 'none'; " +
                "script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' data: blob: https:; " +
                "style-src 'unsafe-inline' data: https:; img-src data: blob: https:; " +
                'font-src data: https:; media-src data: blob: https:; connect-src https: wss:; ' +
                "frame-src https:; form-action 'none'; frame-ancestors 'self' http://loupe.test",
        );
        expect(res.headers.get('permissions-policy')).toBeNull();
        expect(mockup.permissions).toEqual(ALLOWED);
        expect((await t.client().get(`/api/s/${token}`)).body.permissions).toEqual(ALLOWED);
    });

    it('prepares the document once and sends it compressed when accepted', async () => {
        const { t, mockup } = await editorWithMockup();
        const content = `/s/${tokenFromUrl(mockup.shareUrl)}/content`;
        const plain = await t.app.request(content);
        expect(plain.headers.get('content-encoding')).toBeNull();
        expect(plain.headers.get('vary')).toBe('Accept-Encoding');
        const page = await plain.text();

        // Served from memory from now on, even without the stored file.
        rmSync(path.join(t.config.dataDir, 'mockups'), { recursive: true });
        const gzip = await t.app.request(content, { headers: { 'accept-encoding': 'gzip, br' } });
        expect(gzip.headers.get('content-encoding')).toBe('gzip');
        expect(gunzipSync(await gzip.arrayBuffer()).toString()).toBe(page);

        for (const encoding of ['gzip;q=0', 'identity']) {
            const res = await t.app.request(content, { headers: { 'accept-encoding': encoding } });
            expect(res.headers.get('content-encoding')).toBeNull();
            expect(await res.text()).toBe(page);
        }
    });

    it('serves a rebuilt bridge without a restart', async () => {
        const { t, mockup } = await editorWithMockup();
        const content = `/s/${tokenFromUrl(mockup.shareUrl)}/content`;
        const before = await t.app.request(content);
        const bridgeFile = path.join(t.config.dataDir, 'bridge.js');
        writeFileSync(bridgeFile, 'window.rebuilt = true;');
        // A later modification time, as a rebuild would leave.
        utimesSync(bridgeFile, new Date(), new Date(Date.now() + 1000));

        const after = await t.app.request(content);
        expect(await after.text()).toContain('<head><script>window.rebuilt = true;</script>');
        expect(after.headers.get('etag')).not.toBe(before.headers.get('etag'));
    });

    it('lets browsers revalidate their copy, while still checking access', async () => {
        const { t, editor, mockup } = await editorWithMockup();
        const content = `/s/${tokenFromUrl(mockup.shareUrl)}/content`;
        const first = await t.app.request(content, { headers: { 'accept-encoding': 'gzip' } });
        const etag = first.headers.get('etag') ?? '';
        expect(etag).toMatch(/^W\/"[0-9a-f]{64}-[\w-]{43}"$/);
        expect(first.headers.get('cache-control')).toBe('private, no-cache');
        expect(first.headers.get('content-encoding')).toBe('gzip');

        // The tag is weak, as it names the plain and the compressed document; both forms match.
        for (const tag of [etag, etag.slice(2)]) {
            const again = await t.app.request(content, { headers: { 'if-none-match': tag } });
            expect(again.status).toBe(304);
            expect(await again.text()).toBe('');
            expect(again.headers.get('content-security-policy')).toMatch(/^sandbox allow-scripts;/);
        }

        await editor.post(`/api/mockups/${mockup.id}/share/regenerate`);
        const revoked = await t.app.request(content, { headers: { 'if-none-match': etag } });
        expect(revoked.status).toBe(404);
    });

    it('describes the shared mockup to viewers', async () => {
        const { t, mockup } = await editorWithMockup();
        const token = tokenFromUrl(mockup.shareUrl);
        const res = await t.client().get(`/api/s/${token}`);
        expect(res.body).toEqual({
            mockupId: mockup.id,
            name: 'checkout',
            archived: false,
            version: 1,
            contentUrl: `/s/${token}/content`,
            permissions: BLOCKED,
            earlierVersions: [],
            me: null,
            canModerate: false,
        });
    });

    it('invalidates the old link when it is regenerated', async () => {
        const { t, editor, mockup } = await editorWithMockup();
        const res = await editor.post(`/api/mockups/${mockup.id}/share/regenerate`);
        expect(res.body.shareUrl).not.toBe(mockup.shareUrl);
        expect((await t.client().get(`/api/s/${tokenFromUrl(mockup.shareUrl)}`)).status).toBe(404);
        expect((await t.client().get(`/api/s/${tokenFromUrl(res.body.shareUrl)}`)).status).toBe(
            200,
        );
    });

    it('does not let other editors manage the mockup', async () => {
        const { t, admin, mockup } = await editorWithMockup();
        const { editor: other } = await inviteEditor(t, admin, 'fran');
        expect((await other.patch(`/api/mockups/${mockup.id}`, { archived: true })).status).toBe(
            404,
        );
        expect((await admin.patch(`/api/mockups/${mockup.id}`, { archived: true })).status).toBe(
            200,
        );
    });
});

describe('mockup versions', () => {
    const stale = {
        status: 409,
        body: {
            error: 'stale_upload',
            message: 'The version or its feedback changed. Review it before uploading.',
        },
    };

    it('requires valid version and feedback fields even on an empty version', async () => {
        const { t, editor, mockup, versionForm } = await editorWithMockup();
        const url = `/api/mockups/${mockup.id}/versions`;
        const invalid = {
            status: 400,
            body: {
                error: 'invalid_request',
                message: 'Reload the mockup before uploading a new version.',
            },
        };
        const file = () => htmlFile('<html>Second</html>', 'second.html');
        expect(await editor.post(url, file())).toMatchObject(invalid);
        for (const [field, value] of Object.entries({
            expectedVersion: '0',
            expectedThreads: '-1',
            expectedLastCommentId: 'invalid',
        })) {
            const form = await versionForm(file());
            form.set(field, value);
            expect(await editor.post(url, form)).toMatchObject(invalid);
        }
        expect(readdirSync(path.join(t.config.dataDir, 'mockups'))).toHaveLength(1);
    });

    it('publishes only one of two simultaneous uploads based on the same empty version', async () => {
        const { t, editor, admin, mockup, versionForm } = await editorWithMockup();
        const url = `/api/mockups/${mockup.id}`;
        const a = await versionForm(htmlFile('<html>From A</html>', 'a.html'));
        const b = await versionForm(htmlFile('<html>From B</html>', 'b.html'));
        const results = await Promise.all([
            editor.post(`${url}/versions`, a),
            admin.post(`${url}/versions`, b),
        ]);
        expect(results).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ status: 201 }),
                expect.objectContaining(stale),
            ]),
        );
        expect((await editor.get(url)).body.version.number).toBe(2);
        expect((await editor.get(`${url}/versions`)).body).toEqual([mockup.version]);
        expect(readdirSync(path.join(t.config.dataDir, 'mockups'))).toHaveLength(2);
    });

    it('rejects new threads and replies and checks the thread count even when the last comment stays', async () => {
        const { t, editor, base, mockup, versionForm, viewer } = await editorWithMockup();
        const { client } = await viewer();
        const url = `/api/mockups/${mockup.id}/versions`;
        const prepare = () => versionForm(htmlFile('<html>Second</html>', 'second.html'));
        const empty = await prepare();
        const first = newThread('First');
        const second = newThread('Second');
        await client.post(`${base}/threads`, first);
        expect(await editor.post(url, empty)).toMatchObject(stale);
        await client.post(`${base}/threads`, second);
        await editor.patch(`${base}/threads/${first.id}`, { status: 'resolved' });
        const beforeReply = await prepare();
        const reply = { id: crypto.randomUUID(), body: 'More feedback' };
        await client.post(`${base}/threads/${second.id}/comments`, reply);
        expect(await editor.post(url, beforeReply)).toMatchObject(stale);
        const both = await prepare();
        expect(both.get('expectedThreads')).toBe('2');
        expect(both.get('expectedLastCommentId')).toBe(reply.id);
        await client.delete(`${base}/comments/${first.comment.id}`);
        expect(await editor.post(url, both)).toMatchObject(stale);
        expect((await editor.get(url)).body).toEqual([]);
        expect((await client.get(`${base}/threads`)).body).toMatchObject([
            { id: second.id, comments: [second.comment, reply] },
        ]);
        expect(readdirSync(path.join(t.config.dataDir, 'mockups'))).toHaveLength(1);
        expect(await editor.post(url, await prepare())).toMatchObject({ status: 201 });
    });

    it('serves a new version on the same link', async () => {
        const { t, editor, project, mockup, versionForm } = await editorWithMockup();
        const next = '<!doctype html><button>Pay now</button>';
        const res = await editor.post(
            `/api/mockups/${mockup.id}/versions`,
            await versionForm(htmlFile(next, 'checkout-v2.html')),
        );
        expect(res.status).toBe(201);
        expect(res.body).toEqual({
            ...mockup,
            version: {
                number: 2,
                originalFilename: 'checkout-v2.html',
                sizeBytes: new TextEncoder().encode(next).byteLength,
                externalRefs: [],
                createdAt: expect.any(String),
            },
        });

        const token = tokenFromUrl(mockup.shareUrl);
        expect((await t.client().get(`/api/s/${token}`)).body).toMatchObject({ version: 2 });
        expect((await t.client().get(`/s/${token}/content`)).body).toContain('Pay now');
        const listed = await editor.get(`/api/projects/${project.id}`);
        expect(listed.body.mockups).toEqual([
            expect.objectContaining({ id: mockup.id, version: res.body.version }),
        ]);
        // Both files stay stored: the first version still references its own.
        expect(readdirSync(path.join(t.config.dataDir, 'mockups'))).toHaveLength(2);
    });

    it('refuses an upload from someone who may not make it without reading the file', async () => {
        const { t, project, mockup } = await editorWithMockup();

        for (const url of [
            `/api/projects/${project.id}/mockups`,
            `/api/mockups/${mockup.id}/versions`,
        ]) {
            // A body of unknown length, as sent in chunks: counting it means reading it.
            let read = 0;
            const body = new ReadableStream(
                {
                    pull(controller) {
                        read += 1;
                        controller.enqueue(new Uint8Array(64 * 1024));
                    },
                },
                { highWaterMark: 0 },
            );
            const res = await t.app.request(url, {
                method: 'POST',
                headers: {
                    origin: t.config.publicUrl,
                    'content-type': 'multipart/form-data; boundary=x',
                },
                body,
                duplex: 'half',
            } as RequestInit);
            expect(res.status).toBe(401);
            expect(read).toBe(0);
        }
    });

    it('checks the file and who uploads it', async () => {
        const { t, admin, editor, mockup, versionForm } = await editorWithMockup();
        const url = `/api/mockups/${mockup.id}/versions`;
        expect(await editor.post(url, htmlFile('just some text', 'notes.html'))).toMatchObject({
            status: 400,
            body: { error: 'not_html' },
        });
        const big = `<html><body>${'x'.repeat(1024 * 1024)}</body></html>`;
        expect(await editor.post(url, htmlFile(big, 'checkout.html'))).toMatchObject({
            status: 413,
            body: { error: 'file_too_large' },
        });
        const { editor: other } = await inviteEditor(t, admin, 'fran');
        expect((await other.post(url, checkoutFile())).status).toBe(404);
        expect((await t.client().post(url, checkoutFile())).status).toBe(401);
        expect(await editor.post(url, await versionForm(checkoutFile()))).toMatchObject({
            status: 409,
            body: {
                error: 'same_file',
                message: 'This file is the same as the current version.',
            },
        });
        expect((await editor.get(`/api/mockups/${mockup.id}`)).body.version.number).toBe(1);
    });

    it('serves earlier versions on the link, for comparison', async () => {
        const { t, editor, mockup, token, uploadVersion } = await editorWithMockup();
        await uploadVersion('<!doctype html><button>Pay now</button>');

        expect((await t.client().get(`/api/s/${token}`)).body.earlierVersions).toEqual([
            {
                number: 1,
                createdAt: expect.any(String),
                contentUrl: `/s/${token}/versions/1/content`,
            },
        ]);
        const first = await t.client().get(`/s/${token}/versions/1/content`);
        expect(first.status).toBe(200);
        expect(first.headers.get('content-security-policy')).toMatch(/^sandbox allow-scripts;/);
        expect(first.body).toContain('<button onclick="pay()">Pay</button>');
        expect((await t.client().get(`/s/${token}/versions/2/content`)).body).toContain('Pay now');
        for (const number of ['3', '0', '01', 'latest']) {
            expect((await t.client().get(`/s/${token}/versions/${number}/content`)).status).toBe(
                404,
            );
        }

        expect((await editor.get(`/api/mockups/${mockup.id}/versions`)).body).toEqual([
            { ...mockup.version, createdAt: expect.any(String) },
        ]);

        // Like the current version, earlier ones stop with the link.
        await editor.post(`/api/mockups/${mockup.id}/share/regenerate`);
        expect((await t.client().get(`/s/${token}/versions/1/content`)).status).toBe(404);
    });

    it('deletes earlier versions with their threads, never the current one', async () => {
        const { t, admin, editor, mockup, base, uploadVersion } = await createSharedMockup();
        await editor.post(`${base}/threads`, newThread('On the first version'));
        await uploadVersion();
        await uploadVersion('<!doctype html><main>Third</main>');
        const url = (number: number | string) => `/api/mockups/${mockup.id}/versions/${number}`;
        const { editor: other } = await inviteEditor(t, admin, 'fran');
        expect((await other.delete(url(1))).status).toBe(404);
        expect((await t.client().delete(url(1))).status).toBe(401);

        expect((await editor.delete(url(1))).status).toBe(204);
        expect((await editor.get(`/api/mockups/${mockup.id}/versions`)).body).toEqual([
            expect.objectContaining({ number: 2 }),
        ]);
        // Its file is gone with it; the other two remain.
        expect(readdirSync(path.join(t.config.dataDir, 'mockups'))).toHaveLength(2);
        expect((await editor.delete(url(1))).status).toBe(404);
        expect((await editor.delete(url('first'))).status).toBe(404);
        expect(await editor.delete(url(3))).toMatchObject({
            status: 409,
            body: { error: 'current_version' },
        });

        // Admins manage every mockup; numbers are never reused.
        expect((await admin.delete(url(2))).status).toBe(204);
        expect((await editor.get(`/api/mockups/${mockup.id}/versions`)).body).toEqual([]);
        const next = await uploadVersion('<!doctype html><main>Fourth</main>');
        expect(next.version.number).toBe(4);
    });

    it('refuses new versions of an archived mockup', async () => {
        const { editor, mockup } = await editorWithMockup();
        await editor.patch(`/api/mockups/${mockup.id}`, { archived: true });
        const next = htmlFile('<!doctype html><html><body>v2</body></html>', 'checkout.html');
        expect(await editor.post(`/api/mockups/${mockup.id}/versions`, next)).toMatchObject({
            status: 409,
            body: { error: 'archived' },
        });
    });
});

describe('mockup feedback', () => {
    it('counts threads and dates the latest comment', async () => {
        const { editor, mockup, base, viewer } = await createSharedMockup();
        expect((await editor.get(`/api/mockups/${mockup.id}`)).body.activity).toEqual({
            openThreads: 0,
            resolvedThreads: 0,
            awaitingThreads: 0,
            lastActivityAt: null,
        });

        const alice = await viewer('Alice');
        const id = crypto.randomUUID();
        await alice.client.post(`${base}/threads`, newThread('Hi', { id }));
        // Editors' threads count too.
        await editor.post(`${base}/threads`, newThread('There', { anchor: PIN_ANCHOR }));
        await editor.patch(`${base}/threads/${id}`, { status: 'resolved' });

        const activity = {
            openThreads: 1,
            resolvedThreads: 1,
            // The open thread is the editor's own, with no answer yet.
            awaitingThreads: 0,
            lastActivityAt: expect.any(String),
        };
        expect((await editor.get(`/api/mockups/${mockup.id}`)).body.activity).toEqual(activity);
        const listed = await editor.get(`/api/projects/${mockup.project.id}`);
        expect(listed.body.mockups[0].activity).toEqual(activity);
    });

    it("counts the open threads whose latest comment is a reviewer's", async () => {
        const { editor, mockup, project, base, viewer } = await createSharedMockup();
        // The count of the mockup, which its project sums and the review space marks thread by
        // thread with the shared rule (the space marks none on archived mockups).
        const awaiting = async () => {
            const own = (await editor.get(`/api/mockups/${mockup.id}`)).body;
            const listed = (await editor.get(`/api/projects/${project.id}`)).body;
            expect(listed.activity.awaitingThreads).toBe(own.activity.awaitingThreads);
            if (!own.archivedAt) {
                const threads: Thread[] = (await editor.get(`${base}/threads`)).body;
                expect(threads.filter(awaitsReply)).toHaveLength(own.activity.awaitingThreads);
            }
            return own.activity.awaitingThreads;
        };
        const reply = (
            client: typeof editor,
            threadId: string,
            body: string,
            id = crypto.randomUUID(),
        ) => client.post(`${base}/threads/${threadId}/comments`, { id, body });

        const { client: alice } = await viewer('Alice');
        const pin = await alice.post(
            `${base}/threads`,
            newThread('Larger buttons', { anchor: PIN_ANCHOR }),
        );
        const question = await editor.post(`${base}/threads`, newThread('Is the menu clear?'));
        expect(await awaiting()).toBe(1);

        await reply(editor, pin.body.id, 'Done in the next version');
        expect(await awaiting()).toBe(0);

        const answerId = crypto.randomUUID();
        await reply(alice, question.body.id, 'Not really', answerId);
        await reply(alice, pin.body.id, 'Thanks');
        expect(await awaiting()).toBe(2);

        // A deleted reply hands the thread back to whoever wrote before it.
        await alice.delete(`${base}/comments/${answerId}`);
        expect(await awaiting()).toBe(1);

        // Archived mockups accept no replies, so nothing waits on them.
        await editor.patch(`/api/mockups/${mockup.id}`, { archived: true });
        expect(await awaiting()).toBe(0);
        await editor.patch(`/api/mockups/${mockup.id}`, { archived: false });

        await editor.patch(`${base}/threads/${pin.body.id}`, { status: 'resolved' });
        expect(await awaiting()).toBe(0);

        await reply(editor, pin.body.id, 'Shipped');
        expect(await awaiting()).toBe(0);
        await reply(alice, pin.body.id, 'Still small on mobile');
        expect(await awaiting()).toBe(1);
        const reopened = { openThreads: 2, resolvedThreads: 0, awaitingThreads: 1 };
        expect((await editor.get(`/api/projects/${project.id}`)).body.activity).toEqual(reopened);
        expect((await editor.get(`/api/mockups/${mockup.id}`)).body.activity).toMatchObject(
            reopened,
        );
    });

    it('lists viewers to the editors of the mockup only', async () => {
        const { t, admin, mockup } = await createSharedMockup();
        const { editor: fran } = await inviteEditor(t, admin, 'fran');
        expect((await fran.get(`/api/mockups/${mockup.id}/reviewers`)).status).toBe(404);
        expect((await admin.get(`/api/mockups/${mockup.id}/reviewers`)).body).toEqual([]);
    });
});
