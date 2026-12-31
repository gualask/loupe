import { z } from 'zod';
import { webUrlSchema } from './http.ts';
import { updateSchema } from './update.ts';

export const ROLES = ['admin', 'editor'] as const;
export const roleSchema = z.enum(ROLES);
export type Role = z.infer<typeof roleSchema>;

export const INVITE_HOURS = 48;
export const ACCOUNT_NAME_MAX_LENGTH = 64;
export const PASSWORD_MIN_LENGTH = 10;
const USERNAME_MIN = 3;
const USERNAME_MAX = 32;
// HTML 'pattern' anchors the expression itself. Escape the dash for Unicode sets.
export const USERNAME_PATTERN = String.raw`[A-Za-z0-9._\-]{${USERNAME_MIN},${USERNAME_MAX}}`;
export const USERNAME_HINT = `${USERNAME_MIN}–${USERNAME_MAX} characters: letters, digits, dot, dash or underscore`;

const usernameSchema = z
    .string()
    .trim()
    .toLowerCase()
    .regex(new RegExp(`^${USERNAME_PATTERN}$`), USERNAME_HINT);

const passwordSchema = z
    .string()
    .min(PASSWORD_MIN_LENGTH, `At least ${PASSWORD_MIN_LENGTH} characters`)
    .max(200, 'At most 200 characters');

const displayNameSchema = z
    .string()
    .trim()
    .min(1, 'Required')
    .max(ACCOUNT_NAME_MAX_LENGTH, `At most ${ACCOUNT_NAME_MAX_LENGTH} characters`);

export const loginRequestSchema = z.object({
    username: usernameSchema,
    password: z.string().min(1).max(200),
});

/** Body for setup and invite tokens. */
export const accountRequestSchema = z.object({
    username: usernameSchema,
    displayName: displayNameSchema,
    password: passwordSchema,
});

/** Body for reset tokens. */
export const resetRequestSchema = z.object({ password: passwordSchema });

export const inviteRequestSchema = z.object({ role: roleSchema });

export const updateUserRequestSchema = updateSchema({ role: roleSchema, disabled: z.boolean() });

export const userSchema = z.object({
    id: z.string().min(1),
    username: z.string().min(1),
    displayName: z.string().min(1),
    role: roleSchema,
});
export type User = z.infer<typeof userSchema>;

export const adminUserSchema = userSchema.extend({
    createdAt: z.iso.datetime(),
    disabled: z.boolean(),
});
export type AdminUser = z.infer<typeof adminUserSchema>;
export const adminUsersSchema = adminUserSchema.array();

/** What a single-use account link is for, returned before the form is submitted. */
export const accountTokenInfoSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('setup'), role: z.literal('admin') }),
    z.object({ kind: z.literal('invite'), role: roleSchema }),
    z.object({ kind: z.literal('reset'), username: z.string().min(1) }),
]);
export type AccountTokenInfo = z.infer<typeof accountTokenInfoSchema>;

export const accountLinkSchema = z.object({ url: webUrlSchema, expiresAt: z.iso.datetime() });
export type AccountLink = z.infer<typeof accountLinkSchema>;
