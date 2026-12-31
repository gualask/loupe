import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeStorage, SHARED } from '../../test-utils.ts';
import { createDraftBoxes, offerAtNextLoad } from './drafts.ts';

const general = { kind: 'general' as const };
const reply = { kind: 'reply' as const, threadId: 't1' };

const drafts = createDraftBoxes('m1');

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('drafts', () => {
    it('notifies only the recovered box of this session and releases closed boxes', () => {
        fakeStorage();
        const current = createDraftBoxes('m1');
        const other = createDraftBoxes('m1');
        const opened = vi.fn();
        const unrelated = vi.fn();
        const stop = current.general.onAppend(opened);
        const stopReply = current.reply('t1').onAppend(unrelated);
        const stopOther = other.general.onAppend(unrelated);

        expect(current.restore(general, 'First')).toBe(true);
        stop();
        expect(current.restore(general, 'Second')).toBe(true);
        expect(opened.mock.calls).toEqual([['First']]);
        expect(unrelated).not.toHaveBeenCalled();
        stopReply();
        stopOther();
    });

    it.each([
        ['loupe:draft:m1:gone', 'loupe:draft:m1:general'],
        ['loupe:sending:draft:m1:t1:old-id', 'loupe:draft:m1:t1'],
    ])('keeps %s until the destination can store the text', (source, destination) => {
        const items = fakeStorage({ [source]: 'Unsent', [destination]: 'New text' });
        const listed = new Set(['t1']);
        const write = vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => {
            throw new Error('Storage full');
        });
        expect(drafts.gather(listed)).toBe(false);
        expect(Object.fromEntries(items)).toEqual({
            [source]: 'Unsent',
            [destination]: 'New text',
        });
        write.mockRestore();
        drafts.gather(listed);
        drafts.gather(listed);
        expect(Object.fromEntries(items)).toEqual({ [destination]: 'New text\n\nUnsent' });
    });

    it('keeps each general comment in flight until it is saved over plain HTTP', () => {
        vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
        const items = fakeStorage();
        const first = drafts.send(SHARED.version, general, 'First');
        const second = drafts.send(SHARED.version, general, 'Second');
        expect(first.id).not.toBe(second.id);
        const pending = () => [...items.values()].map((item) => JSON.parse(item).body);
        expect(pending()).toEqual(['First', 'Second']);
        first.settle(true);
        expect(pending()).toEqual(['Second']);
        second.settle(true);
        expect(items.size).toBe(0);
    });

    it('sets text aside in the general comment box and offers it at the next load', () => {
        const items = fakeStorage({ 'loupe:draft:m1:general': 'Typed before' });
        drafts.setAside('Too small');
        expect(Object.fromEntries(items)).toEqual({
            'loupe:draft:m1:general': 'Typed before\n\nToo small',
            'loupe:draft-offer:m1': 'yes',
        });

        expect(drafts.gather(new Set())).toBe(true);
        expect(drafts.gather(new Set())).toBe(false);
        expect(Object.fromEntries(items)).toEqual({
            'loupe:draft:m1:general': 'Typed before\n\nToo small',
        });
    });

    it('moves the replies to threads that are gone into the general comment box', () => {
        const items = fakeStorage({
            'loupe:draft:m1:old-thread': 'A reply on version 1',
            'loupe:draft:m1:t1': 'A reply on this version',
            'loupe:draft:m1:blank-thread': ' ',
            'loupe:draft:m2:old-thread': 'Another mockup',
        });
        expect(drafts.gather(new Set(['t1']))).toBe(true);
        expect(Object.fromEntries(items)).toEqual({
            'loupe:draft:m1:t1': 'A reply on this version',
            'loupe:draft:m2:old-thread': 'Another mockup',
            'loupe:draft:m1:general': 'A reply on version 1',
        });
    });

    it('keeps text out of its box while it is sent, and puts it back unless saved', () => {
        const items = fakeStorage({ 'loupe:draft:m1:t1': 'First' });
        const first = drafts.send(SHARED.version, reply, 'First');
        expect([...items.keys()]).toEqual([`loupe:submission:m1:${first.id}`]);

        const second = drafts.send(SHARED.version, reply, 'Second');
        first.settle(true);
        expect([...items.keys()]).toEqual([`loupe:submission:m1:${second.id}`]);
        // Rejected after something new was typed in the box.
        items.set('loupe:draft:m1:t1', 'Third');
        second.settle(false);
        expect(Object.fromEntries(items)).toEqual({ 'loupe:draft:m1:t1': 'Third\n\nSecond' });
    });

    it('recovers interrupted drafts stored by older pages with no comment id', () => {
        const items = fakeStorage({
            'loupe:sending:draft:m1:t1:old-id': 'Sent',
            'loupe:draft:m1:t1': 'Typed after',
            'loupe:sending:draft:m1:general:old-id': 'Also sent',
        });

        expect(drafts.gather(new Set(['t1']))).toBe(false);
        expect(Object.fromEntries(items)).toEqual({
            'loupe:draft:m1:t1': 'Typed after\n\nSent',
            'loupe:draft:m1:general': 'Also sent',
        });
    });

    it('leaves newer text in place if another tab submits its own copy', () => {
        const items = fakeStorage({ 'loupe:draft:m1:general': 'Newer text' });
        const pending = drafts.send(SHARED.version, general, 'Other tab');
        expect(drafts.gather(new Set())).toBe(false);
        pending.settle(true);
        expect(Object.fromEntries(items)).toEqual({ 'loupe:draft:m1:general': 'Newer text' });
    });

    it('offers the general comment box only when asked and when it has text', () => {
        const items = fakeStorage({ 'loupe:draft:m1:general': 'Kept' });
        expect(drafts.gather(new Set())).toBe(false);
        offerAtNextLoad('m1');
        expect(drafts.gather(new Set())).toBe(true);

        items.clear();
        offerAtNextLoad('m1');
        expect(drafts.gather(new Set())).toBe(false);
    });
});
