import { afterEach, expect, it, vi } from 'vitest';
import { accountLinkSchema, userSchema } from '../../shared/api/auth.ts';
import { api, isClientError } from './api.ts';

it('treats only 4xx responses as definitive refusals across writes, link checks and events', () => {
    expect([0, 304, 399, 400, 409, 499, 500, 503].filter(isClientError)).toEqual([400, 409, 499]);
});

afterEach(() => {
    vi.unstubAllGlobals();
});

it('accepts account links on self-hosted origins', async () => {
    for (const origin of ['http://localhost:3000', 'http://192.168.1.2', 'https://[::1]']) {
        const link = { url: `${origin}/account/token`, expiresAt: '2026-01-01T00:00:00.000Z' };
        vi.stubGlobal('fetch', async () => Response.json(link));
        expect(await api.post('/admin/invites', accountLinkSchema, { role: 'editor' })).toEqual(
            link,
        );
    }
});

it('requires valid JSON for a user and an empty response for a deletion', async () => {
    vi.stubGlobal(
        'fetch',
        vi
            .fn()
            .mockResolvedValueOnce(new Response('{'))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(Response.json({}))
            .mockResolvedValueOnce(new Response(null, { status: 204 })),
    );
    const invalid = { status: 502, code: 'invalid_response' };
    await expect(api.get('/auth/me', userSchema)).rejects.toMatchObject(invalid);
    await expect(api.get('/auth/me', userSchema)).rejects.toMatchObject(invalid);
    await expect(api.delete('/projects/id')).rejects.toMatchObject(invalid);
    await expect(api.delete('/projects/id')).resolves.toBeUndefined();
});

it('keeps the HTTP status when a proxy sends an unrelated error body', async () => {
    vi.stubGlobal('fetch', async () => Response.json(null, { status: 403 }));
    await expect(api.get('/auth/me', userSchema)).rejects.toMatchObject({
        status: 403,
        code: 'unknown_error',
    });
});
