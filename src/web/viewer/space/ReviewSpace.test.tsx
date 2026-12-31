// @vitest-environment happy-dom
// @vitest-environment-options { "settings": { "enableIframePageLoading": true } }
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { LocationProvider } from 'preact-iso';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SharedVersion } from '../../../shared/api/projects.ts';
import {
    createThreadRequestSchema,
    type ShareEvent,
    type Thread,
    VERSION_HEADER,
} from '../../../shared/api/reviews.ts';
import { PIN_ANCHOR } from '../../../shared/test-fixtures.ts';
import { ANN, BOB, comment, SHARED, thread } from '../../test-utils.ts';
import { createDraftBoxes } from '../drafts/drafts.ts';
import { newPin, savePinDraft } from '../drafts/pin-drafts.ts';
import { ReviewSpace } from './ReviewSpace.tsx';

const button = (label: string) =>
    document.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement;
const box = () => document.querySelector('textarea');
const click = (label: string) => act(async () => button(label).click());
const changed = () => Response.json({ error: 'version_changed' }, { status: 409 });

/** Mount a fresh page with the same local storage, as after Reload. */
async function openVersion(version: number, guest = false, earlierVersions: SharedVersion[] = []) {
    await act(() => render(null, document.body));
    await act(() =>
        render(
            <LocationProvider>
                <ReviewSpace
                    token="tok"
                    shared={{
                        ...SHARED,
                        me: guest ? null : SHARED.me,
                        version,
                        earlierVersions,
                        contentUrl: 'about:blank#mockup',
                    }}
                    viewerKey={guest ? null : 'key'}
                    onUnavailable={() => {}}
                />
            </LocationProvider>,
            document.body,
        ),
    );
}

async function writePin(body: string) {
    await click('Place a pin');
    await act(() => {
        window.dispatchEvent(
            new MessageEvent('message', {
                source: document.querySelector<HTMLIFrameElement>('iframe[title="Checkout"]')
                    ?.contentWindow,
                data: { type: 'loupe:picked', anchor: PIN_ANCHOR },
            }),
        );
    });
    await act(() => {
        const input = box() as HTMLTextAreaElement;
        input.value = body;
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
}

function server() {
    const sent: unknown[] = [];
    const state = {
        sent,
        shared: SHARED,
        threads: [] as Thread[],
        events: undefined as Promise<Response> | undefined,
        oldThreads: undefined as Promise<Response> | undefined,
        waitingForOldThreads: false,
    };
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        if (url.endsWith('/events')) return state.events ?? new Response(new ReadableStream());
        if (url === '/api/s/tok') return Response.json(state.shared);
        if (init.method === 'POST') {
            const pin = createThreadRequestSchema.parse(JSON.parse(String(init.body)));
            sent.push(pin);
            if (state.oldThreads) return changed();
            return Response.json(
                thread(pin.id, {
                    comments: [comment(pin.id, pin.comment.body, { id: pin.comment.id })],
                }),
            );
        }
        if (new Headers(init.headers).get(VERSION_HEADER) === '1' && state.oldThreads) {
            state.waitingForOldThreads = true;
            return state.oldThreads;
        }
        return Response.json(state.threads);
    });
    return state;
}

afterEach(() => {
    render(null, document.body);
    localStorage.clear();
    vi.unstubAllGlobals();
});

it('starts with the panel closed when it would cover the mockup', async () => {
    server();
    const style = document.documentElement.style;
    style.setProperty('--review-panel-overlay', '1');
    try {
        await openVersion(1);
        expect(document.querySelector('aside')).toBeNull();
        style.setProperty('--review-panel-overlay', '0');
        await openVersion(1);
        expect(document.querySelector('aside')).not.toBeNull();
    } finally {
        style.removeProperty('--review-panel-overlay');
    }
});

it('verifies a key from another tab and reconnects the open review as that viewer', async () => {
    const streams: (string | null)[] = [];
    const checks: (string | null)[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        const key = new Headers(init.headers).get('x-loupe-viewer');
        if (url.endsWith('/events')) {
            streams.push(key);
            return new Response(new ReadableStream());
        }
        if (url.endsWith('/threads')) return Response.json([]);
        checks.push(key);
        return Response.json(key ? SHARED : { ...SHARED, me: null });
    });
    await openVersion(1, true);
    const joinedElsewhere = (mockup: string) => {
        const key = `loupe:viewer:${mockup}`;
        localStorage.setItem(key, 'viewer-key');
        window.dispatchEvent(new StorageEvent('storage', { key, newValue: 'viewer-key' }));
    };
    joinedElsewhere('m2');
    expect(checks).toEqual([null]);
    joinedElsewhere('m1');
    await vi.waitFor(() => expect(button('You: Ann')).not.toBeNull());
    expect(streams).toEqual([null, 'viewer-key']);
    expect(checks).toEqual([null, 'viewer-key', 'viewer-key']);
    expect(button('Dismiss')).toBeNull();
});

describe('returning to the review', () => {
    const focus = () =>
        act(async () => {
            window.dispatchEvent(new Event('focus'));
        });

    it('closes a deleted comparison and keeps the current frame and draft through archive changes', async () => {
        const state = server();
        const earlier = {
            number: 1,
            createdAt: '2026-10-01T00:00:00.000Z',
            contentUrl: 'about:blank#earlier',
        };
        state.shared = { ...SHARED, version: 2, earlierVersions: [earlier] };
        await openVersion(2, false, [earlier]);
        const frame = document.querySelector('main iframe');
        await click('Compare with an earlier version');
        expect(document.querySelectorAll('main iframe')).toHaveLength(2);
        await writePin('Align left');

        state.shared = { ...state.shared, archived: true, earlierVersions: [] };
        await focus();
        await vi.waitFor(() => expect(button('Place a pin').disabled).toBe(true));
        expect(button('General comment').disabled).toBe(true);
        expect(button('Send').disabled).toBe(true);
        expect(box()?.value).toBe('Align left');
        expect(button('Compare with an earlier version')).toBeNull();
        expect(document.querySelectorAll('main iframe')).toHaveLength(1);
        expect(document.querySelector('main iframe')).toBe(frame);

        state.shared = { ...state.shared, archived: false };
        // A tab can become visible without receiving window focus.
        await act(async () => {
            document.dispatchEvent(new Event('visibilitychange'));
        });
        await vi.waitFor(() => expect(button('Send').disabled).toBe(false));
        expect(button('Place a pin').disabled).toBe(false);
        expect(button('General comment').disabled).toBe(false);
        expect(box()?.value).toBe('Align left');

        state.shared = { ...state.shared, version: 3 };
        await focus();
        await vi.waitFor(() => expect(document.body.textContent).toContain('A new version'));
        expect(button('Send').disabled).toBe(true);
        expect(box()?.value).toBe('Align left');
        expect(document.querySelector('main iframe')).toBe(frame);
        expect(state.sent).toEqual([]);
    });

    it('makes an open edit read-only until the mockup is unarchived', async () => {
        const state = server();
        state.threads = [thread('t1', { comments: [comment('t1', 'Original')] })];
        await openVersion(1);
        const row = () => document.querySelector<HTMLButtonElement>('aside li button');
        await vi.waitFor(() => expect(row()).not.toBeNull());
        await act(async () => row()?.click());
        await click('Edit');
        const input = box() as HTMLTextAreaElement;
        await act(() => {
            input.value = 'Still editing';
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        state.shared = { ...SHARED, archived: true };
        await focus();
        await vi.waitFor(() => expect(button('Save').disabled).toBe(true));
        expect(input.readOnly).toBe(true);
        state.shared = SHARED;
        await focus();
        await vi.waitFor(() => expect(button('Save').disabled).toBe(false));
        expect(input.readOnly).toBe(false);
        expect(box()?.value).toBe('Still editing');
    });
});

describe('comment history', () => {
    const panel = () => document.querySelector('aside');
    const preview = () => panel()?.querySelector('li button')?.textContent;
    const retry = () =>
        Array.from(document.querySelectorAll('aside button')).find(
            (b) => b.textContent === 'Retry',
        ) as HTMLButtonElement | undefined;

    function liveEvents() {
        const channel = new TransformStream<Uint8Array, Uint8Array>();
        const writer = channel.writable.getWriter();
        const send = (event: ShareEvent) =>
            writer.write(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
        return { stream: new Response(channel.readable), send };
    }

    it('warns a guest when a thread is resolved while they type and keeps the reply focused', async () => {
        const state = server();
        state.shared = { ...SHARED, me: null };
        const { stream, send } = liveEvents();
        state.events = Promise.resolve(stream);
        const original = thread('t1', { comments: [comment('t1', 'Original')] });
        state.threads = [original];
        await openVersion(1, true);
        await vi.waitFor(() => expect(preview()).toContain('Original'));
        await act(() => panel()?.querySelector<HTMLButtonElement>('li button')?.click());
        const input = box() as HTMLTextAreaElement;
        await act(() => {
            input.value = 'Still an issue';
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        const warning = 'Replying will reopen this thread.';
        expect(document.body.textContent).not.toContain(warning);
        await send({
            type: 'thread',
            thread: { ...original, status: 'resolved', resolvedAt: new Date().toISOString() },
        });
        await vi.waitFor(() => expect(document.body.textContent).toContain(warning));
        const hint = document.getElementById(input.getAttribute('aria-describedby') ?? '');
        expect(hint?.textContent).toBe(warning);
        expect(document.activeElement).toBe(input);
        expect(input.value).toBe('Still an issue');
        await send({ type: 'thread', thread: original });
        await vi.waitFor(() => expect(document.body.textContent).not.toContain(warning));
        expect(input.hasAttribute('aria-describedby')).toBe(false);
        expect(box()).toBe(input);
        expect(input.value).toBe('Still an issue');
    });

    it('shows the first visible reply and its author and time while keeping the pin under Mine', async () => {
        const state = server();
        const { stream, send } = liveEvents();
        state.events = Promise.resolve(stream);
        const opening = comment('t1', 'Original');
        const reply = comment('t1', 'Move left', {
            author: BOB,
            createdAt: new Date(Date.now() - 120_000).toISOString(),
        });
        const later = comment('t1', 'Agreed', { createdAt: new Date().toISOString() });
        const pin = thread('t1', { number: 7, comments: [opening, reply, later] });
        state.threads = [pin];
        await openVersion(1);
        await vi.waitFor(() => expect(preview()).toContain('Original'));
        expect(preview()).not.toContain('Started by');
        const mine = Array.from(document.querySelectorAll<HTMLButtonElement>('aside button')).find(
            (b) => b.textContent === 'Mine',
        );
        await act(() => mine?.click());
        expect(mine?.getAttribute('aria-pressed')).toBe('true');
        await send({
            type: 'thread',
            thread: { ...pin, comments: [{ ...opening, deleted: true, body: '' }, reply, later] },
        });
        await vi.waitFor(() => expect(preview()).toContain('Move left'));
        expect(preview()).toContain('Bob');
        expect(preview()).toContain('2 minutes ago');
        expect(panel()?.querySelector('time')?.dateTime).toBe(reply.createdAt);
        expect(preview()).toContain('Started by Ann');
        expect(preview()).toContain('1 reply');
        expect(preview()).not.toContain('Agreed');
    });

    it.each([
        { author: ANN, showStarter: false },
        { author: { ...BOB, displayName: ANN.displayName }, showStarter: true },
    ])(
        'distinguishes viewers with the same name in general thread previews ($author.id)',
        async ({ author, showStarter }) => {
            const state = server();
            const reply = comment('t1', 'Still here', {
                author,
                createdAt: new Date().toISOString(),
            });
            state.threads = [
                thread('t1', {
                    kind: 'general',
                    anchor: null,
                    comments: [
                        comment('t1', '', { deleted: true }),
                        comment('t1', '', { author: BOB, deleted: true }),
                        reply,
                    ],
                }),
            ];
            await openVersion(1);
            await vi.waitFor(() => expect(preview()).toContain('Still here'));
            expect(panel()?.querySelector('time')?.dateTime).toBe(reply.createdAt);
            expect(preview()?.includes('Started by Ann')).toBe(showStarter);
        },
    );

    it('only shows an empty review once the thread list has loaded', async () => {
        const held = Promise.withResolvers<Response>();
        vi.stubGlobal('fetch', async (url: string) => {
            if (url === '/api/s/tok') return Response.json(SHARED);
            return url.endsWith('/events') ? new Response(new ReadableStream()) : held.promise;
        });
        await openVersion(1);
        expect(panel()?.textContent).not.toContain('No open comments yet.');
        expect(button('Comments panel, 0 open')).toBeNull();
        await vi.waitFor(() => expect(panel()?.querySelector('[role=status]')).not.toBeNull());
        held.resolve(Response.json([]));
        await vi.waitFor(() => expect(panel()?.textContent).toContain('No open comments yet.'));
        expect(button('Comments panel, 0 open')).not.toBeNull();
        expect(panel()?.querySelector('[role=status]')).toBeNull();
    });

    it('keeps live comments visible after a 502, during Retry and alongside the recovered history', async () => {
        const held = Promise.withResolvers<Response>();
        let lists = 0;
        let streams = 0;
        const { stream, send } = liveEvents();
        vi.stubGlobal('fetch', async (url: string) => {
            if (url === '/api/s/tok') return Response.json(SHARED);
            if (url.endsWith('/events')) {
                streams++;
                return stream;
            }
            if (++lists === 1) return new Response('Bad gateway', { status: 502 });
            return held.promise;
        });
        await openVersion(1);
        await vi.waitFor(() => expect(retry()).toBeDefined());
        expect(panel()?.querySelector('[role=alert]')?.textContent).toContain('comments');
        expect(panel()?.textContent).not.toContain('No open comments yet.');
        expect(button('Comments panel, 0 open')).toBeNull();
        const live = thread('live', { comments: [comment('live', 'During outage')] });
        await send({ type: 'thread', thread: live });
        await vi.waitFor(() => expect(panel()?.textContent).toContain('During outage'));
        await act(() => retry()?.click());
        expect(retry()).toBeUndefined();
        expect(panel()?.textContent).toContain('During outage');
        const newer = thread('new', { comments: [comment('new', 'During retry')] });
        await send({ type: 'thread', thread: newer });
        await vi.waitFor(() => expect(panel()?.textContent).toContain('During retry'));
        held.resolve(
            Response.json([thread('old', { comments: [comment('old', 'Before outage')] }), live]),
        );
        await vi.waitFor(() => expect(panel()?.textContent).toContain('Before outage'));
        expect(panel()?.textContent).toContain('During outage');
        expect(panel()?.textContent).toContain('During retry');
        expect(panel()?.querySelectorAll('li')).toHaveLength(3);
        expect(panel()?.querySelector('[role=alert]')).toBeNull();
        expect(button('Comments panel, 3 open')).not.toBeNull();
        expect(lists).toBe(2);
        expect(streams).toBe(1);
    });
});

describe('submission recovery', () => {
    it.each(['general', 'pin'])(
        'does not recover a %s still being sent by another page',
        async (kind) => {
            const pending = Promise.withResolvers<Response>();
            const submitted =
                Promise.withResolvers<ReturnType<typeof createThreadRequestSchema.parse>>();
            vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
                if (url.endsWith('/events')) return new Response(new ReadableStream());
                if (url === '/api/s/tok') return Response.json(SHARED);
                if (init.method === 'POST') {
                    submitted.resolve(
                        createThreadRequestSchema.parse(JSON.parse(String(init.body))),
                    );
                    return pending.promise;
                }
                return Response.json([]);
            });
            await openVersion(1);
            if (kind === 'pin') await writePin('Still sending');
            else {
                await click('General comment');
                await act(() => {
                    const input = box() as HTMLTextAreaElement;
                    input.value = 'Still sending';
                    input.dispatchEvent(new Event('input', { bubbles: true }));
                });
            }
            await click('Send');
            const sent = await submitted.promise;
            // A second page can read the same storage while the first one's POST is pending.
            await openVersion(1);
            await vi.waitFor(() => expect(button('Comments panel, 0 open')).not.toBeNull());
            expect(box()).toBeNull();
            await click('General comment');
            expect(box()?.value).toBe('');
            await act(async () => {
                pending.resolve(
                    Response.json(
                        thread(sent.id, {
                            comments: [
                                comment(sent.id, sent.comment.body, { id: sent.comment.id }),
                            ],
                        }),
                    ),
                );
            });
            await vi.waitFor(() => expect(localStorage.length).toBe(0));
            expect(box()?.value).toBe('');
        },
    );

    it.each(['thread', 'inspection', 'manual switch'])(
        'shows a delayed recovery once after leaving another tool (%s)',
        async (tool) => {
            const state = server();
            const earlierVersions = [
                {
                    number: 1,
                    createdAt: '2026-10-01T00:00:00.000Z',
                    contentUrl: 'about:blank#earlier',
                },
            ];
            state.shared = { ...SHARED, version: 2, earlierVersions };
            state.threads = [thread('t1', { comments: [comment('t1', 'Original')] })];
            const held = Promise.withResolvers<Response>();
            state.oldThreads = held.promise;
            localStorage.setItem(
                'loupe:submission:m1:interrupted',
                JSON.stringify({ target: { kind: 'general' }, version: 1, body: 'Recover me' }),
            );
            await openVersion(2, false, earlierVersions);
            await vi.waitFor(() => expect(state.waitingForOldThreads).toBe(true));
            if (tool !== 'inspection') {
                await act(async () =>
                    document.querySelector<HTMLButtonElement>('aside li button')?.click(),
                );
                expect(button('Close')).not.toBeNull();
            } else {
                await click('Place a pin');
            }
            await act(async () => held.resolve(Response.json([])));
            await vi.waitFor(() =>
                expect(createDraftBoxes('m1').general.read()).toBe('Recover me'),
            );
            expect(box()?.value).not.toBe('Recover me');
            if (tool === 'manual switch') await click('General comment');
            else if (tool === 'thread') await click('Close');
            else
                await act(() => {
                    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
                });
            await vi.waitFor(() => expect(box()?.value).toBe('Recover me'));
            await click('Cancel');
            expect(box()).toBeNull();
            expect(state.sent).toEqual([]);
        },
    );

    it('checks the original version before moving interrupted pin text to a newer version', async () => {
        const earlier = {
            number: 1,
            createdAt: '2026-10-01T00:00:00.000Z',
            contentUrl: 'about:blank#earlier',
        };
        const saved = newPin(PIN_ANCHOR);
        const missing = newPin(PIN_ANCHOR);
        const versions: string[] = [];
        for (const [target, body] of [
            [saved, 'Already sent'],
            [missing, 'Never arrived'],
        ] as const) {
            localStorage.setItem(
                `loupe:submission:m1:${crypto.randomUUID()}`,
                JSON.stringify({
                    target,
                    body,
                    version: 1,
                }),
            );
        }
        vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
            if (url.endsWith('/events')) return new Response(new ReadableStream());
            if (url === '/api/s/tok')
                return Response.json({ ...SHARED, version: 2, earlierVersions: [earlier] });
            const version = new Headers(init.headers).get(VERSION_HEADER) ?? '';
            versions.push(version);
            return Response.json(
                version === '1'
                    ? [thread(saved.id, { comments: [comment(saved.id, 'Already sent')] })]
                    : [],
            );
        });
        await openVersion(2, false, [earlier]);
        await vi.waitFor(() => expect(box()?.value).toBe('Never arrived'));
        expect(versions).toContain('1');
        expect(localStorage.length).toBe(1);
        expect(createDraftBoxes('m1').general.read()).toBe('Never arrived');
        expect(document.body.textContent).toContain('General comment');
    });

    it('appends interrupted text to an already open box without replacing new typing', async () => {
        server();
        await openVersion(1);
        await vi.waitFor(() => expect(button('Comments panel, 0 open')).not.toBeNull());
        await click('General comment');
        const input = box() as HTMLTextAreaElement;
        await act(() => {
            input.value = 'Still typing';
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        const key = `loupe:submission:m1:${crypto.randomUUID()}`;
        const newValue = JSON.stringify({
            target: { kind: 'general' },
            version: 1,
            body: 'Interrupted',
        });
        localStorage.setItem(key, newValue);
        window.dispatchEvent(new StorageEvent('storage', { key, newValue }));
        await vi.waitFor(() => expect(box()?.value).toBe('Still typing\n\nInterrupted'));
        expect(localStorage.getItem(key)).toBeNull();
        expect(createDraftBoxes('m1').general.read()).toBe(box()?.value);
    });
});

describe('pin draft recovery', () => {
    it('reopens the pin at its anchor on the same version and forgets it on success', async () => {
        const { sent } = server();
        await openVersion(1);
        await writePin('Align left');
        await openVersion(1);
        await vi.waitFor(() => expect(box()?.value).toBe('Align left'));
        expect(sent).toEqual([]);
        await click('Send');
        await vi.waitFor(() => expect(document.body.textContent).toContain('Saved'));
        expect(sent).toMatchObject([
            { kind: 'pin', anchor: PIN_ANCHOR, comment: { body: 'Align left' } },
        ]);
        expect(localStorage.length).toBe(0);
    });

    it('discards the pin on Cancel or Escape, preserving any general comment', async () => {
        server();
        createDraftBoxes('m1').general.save('General');
        await openVersion(1);
        await writePin('Cancel this');
        await click('Cancel');
        await writePin('Cancel this too');
        await act(() => {
            box()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        expect(box()).toBeNull();
        expect(createDraftBoxes('m1').general.read()).toBe('General');
        expect(localStorage.length).toBe(1);
    });

    it('does not reopen a pin saved just before a reload', async () => {
        const state = server();
        const target = newPin(PIN_ANCHOR);
        savePinDraft('m1', { target, version: 1, body: 'Already saved' });
        state.threads.push(thread(target.id, { comments: [comment(target.id, 'Already saved')] }));
        await openVersion(1);
        await vi.waitFor(() => expect(localStorage.length).toBe(0));
        expect(document.body.textContent).toContain('Already saved');
        expect(box()).toBeNull();
        expect(state.sent).toEqual([]);
    });

    it('offers several interrupted pins separately, even after switching tools', async () => {
        const { sent } = server();
        await openVersion(1);
        await writePin('First');
        await writePin('Second');
        await openVersion(1);
        await vi.waitFor(() => expect(box()).not.toBeNull());
        const first = box()?.value;
        await click('Cancel');
        expect(new Set([first, box()?.value])).toEqual(new Set(['First', 'Second']));
        await click('Cancel');
        expect(box()).toBeNull();
        expect(sent).toEqual([]);
        expect(localStorage.length).toBe(0);
    });

    it('offers text still being typed on a replaced version without submitting it', async () => {
        const state = server();
        const events = Promise.withResolvers<Response>();
        state.events = events.promise;
        createDraftBoxes('m1').general.save('General');
        await openVersion(1);
        await writePin('Move this');
        events.resolve(changed());
        await vi.waitFor(() => expect(button('Send').disabled).toBe(true));
        state.events = undefined;
        await openVersion(2);
        await vi.waitFor(() => expect(box()?.value).toBe('General\n\nMove this'));
        expect(document.body.textContent).toContain('General comment');
        expect(state.sent).toEqual([]);
    });

    it('offers a rejected pin exactly once even if the old thread list is still loading', async () => {
        const state = server();
        await openVersion(1);
        await writePin('Check size');
        const held = Promise.withResolvers<Response>();
        state.oldThreads = held.promise;
        await click('Send');
        await vi.waitFor(() => expect(document.body.textContent).toContain('A new version'));
        expect(state.waitingForOldThreads).toBe(true);
        await openVersion(2);
        await vi.waitFor(() => expect(box()?.value).toBe('Check size'));
        await act(async () => {
            held.resolve(Response.json([]));
        });
        await openVersion(2);
        await click('General comment');
        expect(box()?.value).toBe('Check size');
        expect(state.sent).toHaveLength(1);
    });

    it('restores previous-version text before a slow thread list can overwrite new typing', async () => {
        const state = server();
        savePinDraft('m1', { target: newPin(PIN_ANCHOR), version: 1, body: 'Old pin' });
        const events = Promise.withResolvers<Response>();
        state.events = events.promise;
        await openVersion(2);
        await click('General comment');
        const input = box() as HTMLTextAreaElement;
        expect(input.value).toBe('Old pin');
        await act(() => {
            input.value += ' edited';
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        events.resolve(new Response(new ReadableStream()));
        await vi.waitFor(() => expect(localStorage.length).toBe(1));
        expect(box()?.value).toBe('Old pin edited');
        expect(state.sent).toEqual([]);
    });
});

describe('late draft recovery while typing', () => {
    async function type(text: string) {
        await act(() => {
            const input = box() as HTMLTextAreaElement;
            input.value += text;
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
    }

    it.each(['rejected post', 'earlier reply'])(
        'keeps the %s on the next keystroke',
        async (scenario) => {
            const previousReply = scenario === 'earlier reply';
            const held = Promise.withResolvers<Response>();
            const version = previousReply ? 2 : 1;
            if (previousReply) createDraftBoxes('m1').reply('old-thread').save('Original');
            vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
                if (url.endsWith('/events')) return new Response(new ReadableStream());
                if (url === '/api/s/tok') return Response.json({ ...SHARED, version });
                if (previousReply || init.method === 'POST') return held.promise;
                return Response.json([]);
            });
            await openVersion(version);
            if (!previousReply) {
                await vi.waitFor(() => expect(button('Comments panel, 0 open')).not.toBeNull());
                await click('General comment');
                await type('Original');
                await click('Send');
            }
            await click('General comment');
            await type('New typing');
            await act(async () => {
                held.resolve(
                    previousReply
                        ? Response.json([])
                        : Response.json(
                              { error: 'too_many_requests', message: 'Slow down.' },
                              { status: 429 },
                          ),
                );
            });
            const draft = createDraftBoxes('m1').general;
            await vi.waitFor(() => expect(box()?.value).toBe('New typing\n\nOriginal'));
            await type('!');
            expect(draft.read()).toBe('New typing\n\nOriginal!');
            expect(box()?.value).toBe(draft.read());
        },
    );

    it.each(['open', 'reopened', 'storage blocked'])(
        'restores a rejected reply exactly once (%s)',
        async (scenario) => {
            const held = Promise.withResolvers<Response>();
            const original = thread('t1', { comments: [comment('t1', 'Thread')] });
            vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
                if (url.endsWith('/events')) return new Response(new ReadableStream());
                if (url === '/api/s/tok') return Response.json(SHARED);
                if (init.method === 'POST') return held.promise;
                return Response.json([original]);
            });
            if (scenario === 'storage blocked') {
                vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
                    throw new DOMException('Blocked', 'SecurityError');
                });
            }
            await openVersion(1);
            await vi.waitFor(() => expect(button('Comments panel, 1 open')).not.toBeNull());
            const select = () =>
                act(() => document.querySelector<HTMLButtonElement>('aside li button')?.click());
            await select();
            await type('My reply');
            await click('Send');
            if (scenario === 'reopened') {
                await click('Close');
                await select();
            }
            await type('New typing');
            await act(async () => {
                held.resolve(
                    Response.json(
                        { error: 'too_many_requests', message: 'Slow down.' },
                        { status: 429 },
                    ),
                );
            });
            await vi.waitFor(() => expect(box()?.value).toBe('New typing\n\nMy reply'));
            await type('!');
            expect(box()?.value).toBe('New typing\n\nMy reply!');
            if (scenario !== 'storage blocked') {
                expect(createDraftBoxes('m1').reply('t1').read()).toBe(box()?.value);
            }
        },
    );
});
