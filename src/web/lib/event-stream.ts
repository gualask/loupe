import type { z } from 'zod';
import { isClientError, readApiError } from './api.ts';
import { INITIAL_RETRY_MS, MAX_RETRY_MS, nextRetryDelay } from './retry.ts';

/** How one connection ended: closed by the server, refused with an API error code, or failed. */
type Outcome =
    { kind: 'ended' } | { kind: 'refused'; code: string | undefined } | { kind: 'failed' };

/**
 * Reads a Server-Sent Events stream with fetch, so requests can carry headers, and reconnects
 * with backoff. `onOpen` runs on every (re)connection. A 4xx answer (e.g. a regenerated link)
 * would not change on retry: the stream then stops and `onRefused` runs with the API error code.
 * Returns the function that closes it.
 */
export function openEventStream<T>(
    url: string,
    headers: Record<string, string>,
    handlers: {
        schema: z.ZodType<T>;
        onOpen: () => void;
        /** Lets the first load proceed if the stream needs to retry before opening. */
        onInitialFailure?: () => void;
        onEvent: (event: T) => void;
        onRefused: (code: string | undefined) => void;
    },
) {
    const controller = new AbortController();
    const { signal } = controller;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let onInitialFailure = handlers.onInitialFailure;

    async function readOnce(): Promise<Outcome> {
        const res = await fetch(url, { headers, signal });
        if (signal.aborted) return { kind: 'ended' };
        if (isClientError(res.status)) {
            return { kind: 'refused', code: (await readApiError(res))?.error };
        }
        if (!res.ok || !res.body) throw new Error(`event stream failed: ${res.status}`);
        onInitialFailure = undefined;
        handlers.onOpen();
        await readEvents(res.body, (data) => handlers.onEvent(handlers.schema.parse(data)), signal);
        return { kind: 'ended' };
    }

    async function connect(delay: number) {
        const started = Date.now();
        const outcome = await readOnce().catch((): Outcome => ({ kind: 'failed' }));
        if (signal.aborted) return;
        if (outcome.kind === 'refused') {
            handlers.onRefused(outcome.code);
            return;
        }
        onInitialFailure?.();
        onInitialFailure = undefined;
        if (signal.aborted) return;
        // A connection that stayed up for a while resets the backoff.
        const next = Date.now() - started > MAX_RETRY_MS ? INITIAL_RETRY_MS : nextRetryDelay(delay);
        retry = setTimeout(() => void connect(next), next);
    }

    void connect(INITIAL_RETRY_MS);
    return () => {
        clearTimeout(retry);
        controller.abort();
    };
}

// A chunk can end in the middle of a message, even between the two newlines.
async function readEvents(
    body: NonNullable<Response['body']>,
    emit: (event: unknown) => void,
    signal: AbortSignal,
) {
    const stream = body.pipeThrough(new TextDecoderStream());
    let buffer = '';
    for await (const value of stream) {
        if (signal.aborted) return;
        const messages = (buffer + value).split('\n\n');
        buffer = messages.pop() ?? '';
        for (const message of messages) emitData(message, emit);
    }
}

function emitData(message: string, emit: (event: unknown) => void) {
    const data = message
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
    if (data) emit(JSON.parse(data));
}
