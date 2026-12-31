import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { shareEventSchema } from '../../shared/api/reviews.ts';
import { openEventStream } from './event-stream.ts';

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it('releases the retry timer when a disconnected review closes', async () => {
    vi.useFakeTimers();
    const request = vi.fn().mockRejectedValue(new Error('Offline'));
    vi.stubGlobal('fetch', request);
    const close = openEventStream(
        '/events',
        {},
        {
            schema: z.unknown(),
            onOpen: vi.fn(),
            onEvent: vi.fn(),
            onRefused: vi.fn(),
        },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    close();
    expect(vi.getTimerCount()).toBe(0);
    expect(request).toHaveBeenCalledOnce();
});

it('decodes split UTF-8 and event delimiters, skips heartbeats and joins data lines', async () => {
    const bytes = new TextEncoder().encode(
        ': heartbeat\n\ndata: {"name":"Zoë"}\n\ndata: {"n":\ndata: 2}\n\n',
    );
    const split = bytes.indexOf(0xc3) + 1;
    const newline = bytes.indexOf(10, split) + 1;
    const stream = new ReadableStream({
        start(controller) {
            controller.enqueue(bytes.slice(0, split));
            controller.enqueue(bytes.slice(split, newline));
            controller.enqueue(bytes.slice(newline));
        },
    });
    const onEvent = vi.fn();
    const onOpen = vi.fn();
    const onRefused = vi.fn();
    vi.stubGlobal('fetch', async () => new Response(stream));
    const close = openEventStream(
        '/events',
        {},
        {
            schema: z.union([z.object({ name: z.string() }), z.object({ n: z.int() })]),
            onOpen,
            onEvent,
            onRefused,
        },
    );
    try {
        await vi.waitFor(() => expect(onEvent.mock.calls).toEqual([[{ name: 'Zoë' }], [{ n: 2 }]]));
        expect(onOpen).toHaveBeenCalledOnce();
        expect(onRefused).not.toHaveBeenCalled();
    } finally {
        close();
    }
});

it('reconnects after an invalid review event and stops on a refusal without a code', async () => {
    vi.useFakeTimers();
    const onEvent = vi.fn();
    const onOpen = vi.fn();
    const onRefused = vi.fn();
    const send = (archived: unknown) =>
        new Response(`data: ${JSON.stringify({ type: 'archived', archived })}\n\n`);
    vi.stubGlobal(
        'fetch',
        vi
            .fn()
            .mockResolvedValueOnce(send('false'))
            .mockResolvedValueOnce(send(false))
            .mockResolvedValueOnce(Response.json(null, { status: 403 })),
    );
    const close = openEventStream(
        '/events',
        {},
        { schema: shareEventSchema, onOpen, onEvent, onRefused },
    );
    try {
        await vi.advanceTimersByTimeAsync(0);
        expect(onEvent).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(6000);
        expect(onOpen).toHaveBeenCalledTimes(2);
        expect(onEvent.mock.calls).toEqual([[{ type: 'archived', archived: false }]]);
        expect(onRefused.mock.calls).toEqual([[undefined]]);
        expect(vi.getTimerCount()).toBe(0);
    } finally {
        close();
    }
});
