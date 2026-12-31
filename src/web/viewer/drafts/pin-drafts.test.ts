import { afterEach, describe, expect, it, vi } from 'vitest';
import { PIN_ANCHOR } from '../../../shared/test-fixtures.ts';
import { fakeStorage } from '../../test-utils.ts';
import { createDraftBoxes } from './drafts.ts';
import { newPin, readPinDrafts, savePinDraft } from './pin-drafts.ts';

const drafts = createDraftBoxes('m1');

afterEach(() => {
    vi.unstubAllGlobals();
});

const collect = (version: number) => readPinDrafts('m1', version, drafts.setAside);

describe('pin drafts', () => {
    it('isolates versions and mockups and skips damaged and cleared drafts', () => {
        const items = fakeStorage({ 'loupe:pin-draft:m1:broken': '{' });
        const draft = { target: newPin(PIN_ANCHOR), version: 2, body: 'Move this' };
        savePinDraft('m1', draft);
        savePinDraft('m2', { ...draft, target: newPin(PIN_ANCHOR), version: 1 });
        expect(collect(1)).toEqual([]);
        expect(collect(2)).toEqual([draft]);
        savePinDraft('m1', { ...draft, body: '  ' });
        expect(collect(2)).toEqual([]);
        expect([...items.keys()]).toEqual([expect.stringMatching(/^loupe:pin-draft:m2:/)]);
    });

    it('keeps the original pin when storage is full and moves its text once space is available', () => {
        fakeStorage();
        const draft = { target: newPin(PIN_ANCHOR), version: 1, body: 'Keep me' };
        savePinDraft('m1', draft);
        const write = vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => {
            throw new DOMException('Full', 'QuotaExceededError');
        });
        collect(2);
        write.mockRestore();
        expect(collect(1)).toEqual([draft]);
        collect(2);
        collect(2);
        expect(collect(1)).toEqual([]);
        expect(createDraftBoxes('m1').general.read()).toBe('Keep me');
    });
});
