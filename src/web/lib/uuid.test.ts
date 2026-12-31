import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from './uuid.ts';

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('randomUUID', () => {
    it('uses the browser UUID when available', () => {
        const id = crypto.randomUUID();
        vi.stubGlobal('crypto', { randomUUID: () => id });
        expect(randomUUID()).toBe(id);
    });

    it.each([
        [0x00, '00000000-0000-4000-8000-000000000000'],
        [0xff, 'ffffffff-ffff-4fff-bfff-ffffffffffff'],
    ])('formats bytes filled with %i as a UUIDv4 on plain HTTP', (byte, expected) => {
        vi.stubGlobal('crypto', { getRandomValues: (bytes: Uint8Array) => bytes.fill(byte) });
        expect(randomUUID()).toBe(expected);
    });
});
