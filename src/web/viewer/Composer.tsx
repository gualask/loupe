import { IconSend2 } from '@tabler/icons-preact';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { COMMENT_MAX_LENGTH } from '../../shared/api/reviews.ts';
import { IconButton } from '../ui/IconButton.tsx';
import { Textarea } from '../ui/Input.tsx';
import { ICON, TEXT } from '../ui/styles.ts';
import { type DraftBox, joinText } from './drafts/drafts.ts';

/**
 * Comment box: Enter sends, Shift+Enter adds a line, Esc cancels. With `draft`, unsent text
 * survives a reload. Rejected submissions return through the same box as recovered drafts.
 */
export function Composer({
    placeholder,
    hint,
    draft,
    initial = '',
    onTextChange,
    disabled = false,
    submitLabel = 'Send',
    onSubmit,
    onCancel,
}: {
    placeholder: string;
    hint?: string;
    draft?: DraftBox;
    initial?: string;
    onTextChange?: (text: string) => void;
    disabled?: boolean;
    submitLabel?: string;
    onSubmit: (body: string) => void;
    onCancel?: () => void;
}) {
    const { text, setText, update } = useCommentText(draft, initial, onTextChange);
    const ref = useRef<HTMLTextAreaElement>(null);
    const hintId = useId();
    useEffect(() => {
        ref.current?.focus();
    }, []);

    function submit() {
        const body = text.trim();
        if (disabled || !body) return;
        setText('');
        onSubmit(body);
    }

    function onKeyDown(event: KeyboardEvent) {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
            event.preventDefault();
            submit();
        } else if (event.key === 'Escape' && onCancel) {
            event.preventDefault();
            event.stopPropagation();
            onCancel();
        }
    }

    return (
        <>
            {hint ? (
                <p id={hintId} role="status" class={`mb-1.5 ${TEXT.meta}`}>
                    {hint}
                </p>
            ) : null}
            <div class="flex items-end gap-2">
                <Textarea
                    ref={ref}
                    aria-describedby={hint ? hintId : undefined}
                    rows={Math.min(6, Math.max(2, text.split('\n').length))}
                    maxLength={COMMENT_MAX_LENGTH}
                    placeholder={placeholder}
                    value={text}
                    readOnly={disabled}
                    onInput={(e) => update(e.currentTarget.value)}
                    onKeyDown={onKeyDown}
                    class="min-w-0 flex-1 resize-none"
                />
                <IconButton
                    label={submitLabel}
                    shortcut="Enter"
                    variant="primary"
                    size="lg"
                    disabled={disabled || !text.trim()}
                    onClick={submit}
                >
                    <IconSend2 size={ICON.lg} />
                </IconButton>
            </div>
        </>
    );
}

function useCommentText(
    draft: DraftBox | undefined,
    initial: string,
    onTextChange?: (text: string) => void,
) {
    const [text, setText] = useState(() => draft?.read() || initial);
    useLayoutEffect(
        () => draft?.onAppend((added) => setText((current) => joinText(current, added))),
        [draft],
    );

    function update(value: string) {
        setText(value);
        draft?.save(value);
        onTextChange?.(value);
    }
    return { text, setText, update };
}
