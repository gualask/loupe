import type { TargetedEvent } from 'preact';
import { useState } from 'preact/hooks';
import { useLocation, useRoute } from 'preact-iso';
import {
    ACCOUNT_NAME_MAX_LENGTH,
    type AccountTokenInfo,
    accountTokenInfoSchema,
    PASSWORD_MIN_LENGTH,
    USERNAME_HINT,
    USERNAME_PATTERN,
    userSchema,
} from '../../shared/api/auth.ts';
import { api } from '../lib/api.ts';
import { useFormSubmit } from '../lib/form.ts';
import { useApiResource } from '../lib/resource.ts';
import { currentUser } from '../lib/session.ts';
import { Button } from '../ui/Button.tsx';
import { CenteredCard } from '../ui/CenteredCard.tsx';
import { FormError } from '../ui/FormError.tsx';
import { CenteredLoadStatus } from '../ui/LoadStatus.tsx';
import { Notice } from '../ui/Notice.tsx';
import { PasswordField } from '../ui/PasswordField.tsx';
import { TEXT } from '../ui/styles.ts';
import { TextField } from '../ui/TextField.tsx';

const TITLES: Record<AccountTokenInfo['kind'], string> = {
    setup: 'Create the admin account',
    invite: 'Create your account',
    reset: 'Choose a new password',
};

/** Handles the single-use setup, invite and password-reset links. */
export function AccountLinkPage() {
    const { params } = useRoute();
    const { route } = useLocation();
    const token = params.token ?? '';
    const resource = useApiResource(`/auth/tokens/${token}`, accountTokenInfoSchema);
    const [form, setForm] = useState({ username: '', displayName: '', password: '' });
    const { error, pending, submit } = useFormSubmit(async () => {
        const reset = resource.status === 'ready' && resource.data.kind === 'reset';
        const body = reset ? { password: form.password } : form;
        currentUser.value = await api.post(`/auth/tokens/${token}`, userSchema, body);
        route('/', true);
    });

    if (resource.status !== 'ready') {
        return (
            <CenteredLoadStatus
                resource={resource}
                missingTitle="Link not valid"
                missing="This link is invalid, expired or already used. Ask an admin for a new one."
            />
        );
    }
    const info = resource.data;

    const set = (field: keyof typeof form) => (e: TargetedEvent<HTMLInputElement>) =>
        setForm({ ...form, [field]: e.currentTarget.value });
    const signedIn = currentUser.value;

    return (
        <CenteredCard title={TITLES[info.kind]}>
            <form class="flex flex-col gap-4" onSubmit={submit}>
                {/* E.g. an admin opening an invite link they just created, to check it. */}
                {signedIn ? (
                    <Notice tone="warning">
                        You are signed in as <strong>{signedIn.username}</strong>. Continuing signs
                        you out and into the account of this link.
                    </Notice>
                ) : null}
                {info.kind === 'reset' ? (
                    <p class={TEXT.secondary}>
                        Account: <strong>{info.username}</strong>
                        {/* Lets password managers store the new password for this account. */}
                        <input
                            type="text"
                            autocomplete="username"
                            value={info.username}
                            hidden
                            readOnly
                        />
                    </p>
                ) : (
                    <>
                        {info.kind === 'invite' && (
                            <p class={TEXT.secondary}>
                                You have been invited as <strong>{info.role}</strong>.
                            </p>
                        )}
                        <TextField
                            label="Username"
                            autocomplete="username"
                            required
                            pattern={USERNAME_PATTERN}
                            hint={`${USERNAME_HINT}.`}
                            value={form.username}
                            onInput={set('username')}
                        />
                        <TextField
                            label="Display name"
                            autocomplete="name"
                            required
                            maxLength={ACCOUNT_NAME_MAX_LENGTH}
                            value={form.displayName}
                            onInput={set('displayName')}
                        />
                    </>
                )}
                <PasswordField
                    label="Password"
                    autocomplete="new-password"
                    required
                    minLength={PASSWORD_MIN_LENGTH}
                    hint={`At least ${PASSWORD_MIN_LENGTH} characters. A few random words work well.`}
                    value={form.password}
                    onInput={set('password')}
                />
                <FormError message={error} />
                <Button type="submit" disabled={pending}>
                    {info.kind === 'reset' ? 'Set password' : 'Create account'}
                </Button>
            </form>
        </CenteredCard>
    );
}
