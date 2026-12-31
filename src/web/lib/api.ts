import { z } from 'zod';

// A client error is final. Transport failures and server errors can be temporary.
export const isClientError = (status: number) => status >= 400 && status < 500;

const errorBody = z.object({ error: z.string(), message: z.string().optional() });

/** A proxy may return HTML or an unrelated JSON value instead of an API error. */
export async function readApiError(res: Response) {
    return errorBody.safeParse(await res.json().catch(() => null)).data;
}

export const noContent = z.void();

// The API sends a message with every error; responses that are not from it (a proxy's 502, a
// rejected cross-site request) get one from their status.
function fallbackMessage(status: number) {
    return status >= 500
        ? `The server had a problem (error ${status}). Retry later.`
        : `The request failed (error ${status}). Reload the page and retry.`;
}

/** An error response from the API: `{ error: <code>, message }`. */
export class ApiError extends Error {
    readonly status: number;
    readonly code: string;

    constructor(status: number, code: string, message?: string) {
        super(message ?? fallbackMessage(status));
        this.status = status;
        this.code = code;
    }
}

type Headers = Record<string, string>;

let onSignedOut = () => {};

/** Called when a request finds the session gone: expired, ended elsewhere or revoked. */
export function handleSignedOut(handler: () => void) {
    onSignedOut = handler;
}

async function request<T>(
    method: string,
    path: string,
    schema: z.ZodType<T>,
    body?: unknown,
    headers: Headers = {},
    signal?: AbortSignal,
): Promise<T> {
    const payload = body instanceof FormData ? body : JSON.stringify(body);
    const res = await fetch(`/api${path}`, {
        method,
        signal,
        headers:
            typeof payload === 'string'
                ? { ...headers, 'content-type': 'application/json' }
                : headers,
        body: payload,
    });
    if (!res.ok) {
        const error = await readApiError(res);
        if (res.status === 401 && error?.error === 'unauthenticated') onSignedOut();
        throw new ApiError(res.status, error?.error ?? 'unknown_error', error?.message);
    }

    // A proxy can truncate a successful response. Never acknowledge a pending write on that basis.
    const data: unknown = res.status === 204 ? undefined : await res.json().catch(() => null);
    const parsed = schema.safeParse(data);
    if (!parsed.success)
        throw new ApiError(502, 'invalid_response', 'Invalid server response. Retry later.');
    return parsed.data;
}

export const api = {
    get: <T>(path: string, schema: z.ZodType<T>, headers?: Headers, signal?: AbortSignal) =>
        request('GET', path, schema, undefined, headers, signal),
    post: <T>(path: string, schema: z.ZodType<T>, body?: unknown, headers?: Headers) =>
        request('POST', path, schema, body, headers),
    patch: <T>(path: string, schema: z.ZodType<T>, body: unknown, headers?: Headers) =>
        request('PATCH', path, schema, body, headers),
    delete: (path: string, headers?: Headers) =>
        request('DELETE', path, noContent, undefined, headers),
    /** Posts a file with any accompanying multipart form fields. */
    upload: <T>(
        path: string,
        schema: z.ZodType<T>,
        file: File,
        fields: Record<string, string> = {},
    ) => {
        const form = new FormData();
        for (const [name, value] of Object.entries(fields)) form.set(name, value);
        form.set('file', file);
        return request('POST', path, schema, form);
    },
};

/** A message suitable for showing next to a form. */
export function errorMessage(error: unknown) {
    if (error instanceof ApiError) return error.message;
    return 'Something went wrong. Check your connection and retry.';
}
