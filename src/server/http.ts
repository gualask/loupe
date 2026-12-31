import type { Context, ErrorHandler } from 'hono';
import { createFactory } from 'hono/factory';
import { HTTPException } from 'hono/http-exception';
import { routePath } from 'hono/route';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import { versionTextSchema } from '../shared/api/versions.ts';
import type { AppEnv } from './types.ts';

export const { defineHandler } = createFactory<AppEnv>();
export const idParam = z.object({ id: z.string().min(1) });

/**
 * Error response shape for the whole API: `{ error: <code>, message }`. The code is for
 * programs, the message is shown to people as is.
 */
export function apiError(status: ContentfulStatusCode, error: string, message: string) {
    return new HTTPException(status, { res: Response.json({ error, message }, { status }) });
}

/** Anything missing, or that the requester may not know exists. */
export function notFound() {
    return apiError(404, 'not_found', 'Not found: it may have been deleted, or the link changed.');
}

/** A version number (1, 2, 3…) as written in a path or header; undefined for anything else. */
export function parseVersionNumber(value: string) {
    return versionTextSchema.safeParse(value).data;
}

/** Parses a JSON body with a Zod schema, or fails with 400 `invalid_request`. */
export async function parseJson<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
    const body: unknown = await c.req.json().catch(() => undefined);
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw apiError(400, 'invalid_request', z.prettifyError(parsed.error));
    return parsed.data;
}

export const handleError: ErrorHandler<AppEnv> = (error, c) => {
    if (error instanceof HTTPException) {
        const { cause, status } = error;
        if (status === 400 && !error.res) {
            return apiError(400, 'invalid_request', 'Invalid request body.').getResponse();
        }
        // Hono groups Standard Schema issues by request target or response.
        if (
            !cause ||
            typeof cause !== 'object' ||
            !('issues' in cause) ||
            !Array.isArray(cause.issues)
        ) {
            return error.getResponse();
        }
        if (status === 400) {
            const issues = cause.issues.flatMap((group) => group.issues);
            return apiError(400, 'invalid_request', z.prettifyError({ issues })).getResponse();
        }
        // The payload and actual URL can contain account or share tokens.
        console.error('Invalid API response', c.req.method, routePath(c));
    } else {
        console.error(error);
    }
    return c.json(
        { error: 'internal_error', message: 'The server had a problem. Retry later.' },
        500,
    );
};
