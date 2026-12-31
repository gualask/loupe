import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSharedMockup, newThread } from '../../server/test-utils.ts';
import { answerConfirmation, askedConfirmation } from './confirm.ts';
import { uploadVersion } from './mockups.ts';
import { mockupContentSrc, reviewSpaceHref } from './share.ts';

afterEach(() => {
    answerConfirmation(false);
    vi.unstubAllGlobals();
});

/** Run the upload flow against the real routes as an editor, with a second editor free to act. */
async function workspace() {
    const ctx = await createSharedMockup();
    const attempts: FormData[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        const body = init.body;
        if (body instanceof FormData) attempts.push(body);
        const result =
            init.method === 'GET' ? await ctx.editor.get(url) : await ctx.editor.post(url, body);
        return Response.json(result.body, { status: result.status });
    });
    const file = new File(['<html>Selected by the editor</html>'], 'selected.html', {
        type: 'text/html',
    });
    const refresh = vi.fn();
    return {
        ...ctx,
        attempts,
        file,
        refresh,
        start: () => uploadVersion(ctx.mockup, file, refresh),
    };
}

const question = (title: string) =>
    vi.waitFor(() => {
        expect(askedConfirmation.value?.title).toBe(title);
        return askedConfirmation.value?.message;
    });

it('opens reviews and documents on the app origin using the server share path', async () => {
    const { mockup, token } = await workspace();
    expect(reviewSpaceHref(mockup)).toBe(`/s/${token}`);
    expect(reviewSpaceHref(mockup, 'a&b')).toBe(`/s/${token}?viewer=a%26b`);
    expect(mockupContentSrc(mockup)).toBe(`/s/${token}/content`);
});

describe('uploading a version', () => {
    it('requires the last comment id even for an empty mockup before uploading', async () => {
        const { mockup, start, refresh } = await workspace();
        const get = vi.fn(async () => Response.json(mockup));
        vi.stubGlobal('fetch', get);
        await expect(start()).rejects.toMatchObject({ status: 502, code: 'invalid_response' });
        expect(get).toHaveBeenCalledTimes(1);
        expect(refresh).not.toHaveBeenCalled();
    });

    it('updates the page and lets the editor cancel when another version has received feedback', async () => {
        const { base, admin, editor, start, refresh, mockup, uploadVersion, attempts } =
            await workspace();
        await admin.post(`${base}/threads`, newThread('On version 1'));
        const pending = start();
        await question('Upload version 2?');
        await uploadVersion();
        await admin.post(`${base}/threads`, newThread('On version 2'));
        answerConfirmation(true);
        expect(await question('Upload version 3?')).toBe(
            'Version 2 replaced version 1. Uploading will hide 1 comment thread on version 2. The share link stays the same.',
        );
        expect(refresh).toHaveBeenLastCalledWith(
            expect.objectContaining({
                version: expect.objectContaining({ number: 2 }),
                activity: expect.objectContaining({ openThreads: 1 }),
            }),
        );
        answerConfirmation(false);
        expect(await pending).toBeUndefined();
        expect(attempts).toHaveLength(1);
        expect((await editor.get(`/api/mockups/${mockup.id}`)).body.version.number).toBe(2);
    });

    it('asks again even when the replacement version has no feedback', async () => {
        const { base, admin, start, uploadVersion, attempts } = await workspace();
        await admin.post(`${base}/threads`, newThread('On version 1'));
        const pending = start();
        await question('Upload version 2?');
        await uploadVersion();
        answerConfirmation(true);
        expect(await question('Upload version 3?')).toContain('Version 2 has no comment threads.');
        expect(attempts).toHaveLength(1);
        answerConfirmation(true);
        expect((await pending)?.version).toMatchObject({
            number: 3,
            originalFilename: 'selected.html',
        });
        expect(attempts.map((form) => form.get('expectedVersion'))).toEqual(['1', '2']);
    });

    it('keeps the file through repeated changes and only retries after a fresh confirmation', async () => {
        const { base, admin, start, attempts, file } = await workspace();
        const first = newThread('First');
        await admin.post(`${base}/threads`, first);
        const pending = start();
        await question('Upload version 2?');
        const second = newThread('Second');
        await admin.post(`${base}/threads`, second);
        answerConfirmation(true);
        const warning = 'Feedback has changed. Uploading will hide 2 comment threads on version 1.';
        expect(await question('Upload version 2?')).toContain(warning);
        expect(attempts).toHaveLength(1);
        const reply = { id: crypto.randomUUID(), body: 'Reply' };
        await admin.post(`${base}/threads/${first.id}/comments`, reply);
        answerConfirmation(true);
        expect(await question('Upload version 2?')).toContain(warning);
        expect(attempts).toHaveLength(2);
        answerConfirmation(true);
        expect((await pending)?.version).toMatchObject({ number: 2, originalFilename: file.name });
        expect(attempts.map((form) => form.get('expectedThreads'))).toEqual(['1', '2', '2']);
        expect(attempts.map((form) => form.get('expectedLastCommentId'))).toEqual([
            first.comment.id,
            second.comment.id,
            reply.id,
        ]);
        for (const form of attempts) expect(form.get('file')).toBe(file);
    });

    it('still uploads directly on an unchanged empty version and propagates other conflicts', async () => {
        const { start, file, attempts, mockup, refresh } = await workspace();
        const current = await start();
        expect(current?.version.number).toBe(2);
        expect(attempts).toHaveLength(1);
        await expect(uploadVersion(current ?? mockup, file, refresh)).rejects.toMatchObject({
            status: 409,
            code: 'same_file',
        });
        expect(attempts).toHaveLength(2);
        expect(askedConfirmation.value).toBeNull();
    });
});
