import type { Context, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { composeHandlers } from 'hono/handler';
import { versionUploadSchema } from '../../shared/api/projects.ts';
import type { insertVersion } from '../db/mockups.ts';
import { apiError, notFound } from '../http.ts';
import type { AppEnv } from '../types.ts';
import { decodeHtml, findExternalRefs } from './html.ts';

// Multipart framing and the name field on top of the file itself.
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;
// Longer names are cut: the name is only shown, and is sent with every listing of the mockup.
const MAX_FILENAME_LENGTH = 255;

/** The first `max` UTF-16 units of `text`, without leaving half of a character such as an emoji. */
export function truncate(text: string, max: number) {
    const cut = text.slice(0, max);
    const last = cut.charCodeAt(cut.length - 1);
    return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

const tooLarge = () => apiError(413, 'file_too_large', 'The file exceeds the upload limit.');

/** Reading of mockup uploads: a multipart form with an HTML `file` of at most `maxBytes`. */
export function createUploadReader(maxBytes: number) {
    const limit = bodyLimit({
        maxSize: maxBytes + MULTIPART_OVERHEAD_BYTES,
        onError: () => {
            throw tooLarge();
        },
    });

    return {
        // Counting a chunked body reads it into memory. Check access first for both upload routes.
        guard(checkAccess: (c: Context<AppEnv>, id: string) => unknown) {
            const authorize: MiddlewareHandler<AppEnv> = async (c, next) => {
                checkAccess(c, c.req.param('id') ?? '');
                await next();
            };
            return composeHandlers(authorize, limit);
        },

        /** The HTML file of an upload, checked, with what is recorded about it and the form fields. */
        async read(c: Context<AppEnv>) {
            const fields = await c.req.parseBody();
            const { file } = fields;
            if (!(file instanceof File)) throw apiError(400, 'invalid_request', 'Missing file.');
            if (file.size > maxBytes) throw tooLarge();
            const bytes = new Uint8Array(await file.arrayBuffer());
            const fileInfo = describeHtml(file.name, bytes);
            return { fields, bytes, fileInfo };
        },
    };
}

function describeHtml(filename: string, bytes: Uint8Array) {
    const html = decodeHtml(bytes);
    if (!html) throw apiError(400, 'not_html', 'The file is not a UTF-8 HTML document.');
    return {
        sizeBytes: bytes.byteLength,
        originalFilename: truncate(filename, MAX_FILENAME_LENGTH),
        externalRefs: findExternalRefs(html),
    };
}

export function versionConfirmation(fields: unknown) {
    const expected = versionUploadSchema.safeParse(fields);
    if (!expected.success) {
        throw apiError(400, 'invalid_request', 'Reload the mockup before uploading a new version.');
    }
    return expected.data;
}

export function versionUploadError(reason: Extract<ReturnType<typeof insertVersion>, string>) {
    switch (reason) {
        case 'archived':
            return apiError(409, 'archived', 'Unarchive this mockup to upload a new version.');
        case 'not_found':
            return notFound();
        case 'same_file':
            return apiError(409, 'same_file', 'This file is the same as the current version.');
        case 'stale_upload':
            return apiError(
                409,
                'stale_upload',
                'The version or its feedback changed. Review it before uploading.',
            );
    }
}
