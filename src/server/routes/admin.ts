import { Hono } from 'hono';
import type { z } from 'zod';
import {
    accountLinkSchema,
    adminUserSchema,
    adminUsersSchema,
    inviteRequestSchema,
    updateUserRequestSchema,
} from '../../shared/api/auth.ts';
import { createAccountLink, isActive, toAdminUser } from '../auth/accounts.ts';
import { currentAdmin, requireAdmin } from '../auth/session.ts';
import { deleteInvitesCreatedBy, deleteResetTokensOfUser } from '../db/account-tokens.ts';
import { atomically, type Db } from '../db/client.ts';
import { deleteUserSessions } from '../db/sessions.ts';
import { findUserById, listUsers, type UserRow, updateUser } from '../db/users.ts';
import { apiError, defineHandler, idParam, notFound } from '../http.ts';
import type { AppDeps, AppEnv } from '../types.ts';

type UserChanges = z.infer<typeof updateUserRequestSchema>;

function changeUser(db: Db, adminId: string, userId: string, changes: UserChanges) {
    const user = findUserById(db, userId);
    if (!user) throw notFound();
    // An admin cannot demote or disable themselves, so at least one admin always remains.
    if (user.id === adminId) {
        throw apiError(409, 'cannot_modify_self', 'You cannot change your own account.');
    }
    const row = updateUser(db, user.id, {
        role: changes.role,
        disabledAt: disabledAtAfter(changes, user),
    });
    revokeLostAccess(db, user.id, changes);
    return row ?? user;
}

/** When the account is disabled after the change: kept from earlier, now, or never. */
function disabledAtAfter({ disabled }: UserChanges, user: UserRow) {
    if (disabled === undefined) return undefined;
    return disabled ? (user.disabledAt ?? new Date()) : null;
}

/** Takes away what a changed account must no longer be able to use. */
function revokeLostAccess(db: Db, userId: string, { role, disabled }: UserChanges) {
    if (disabled) {
        deleteUserSessions(db, userId);
        // They would work again if the account were enabled before they expire.
        deleteResetTokensOfUser(db, userId);
    }
    // Whoever stops being an admin keeps no invite to come back with.
    if (disabled || role === 'editor') deleteInvitesCreatedBy(db, userId);
}

export function adminRoutes(deps: AppDeps) {
    const { db, config } = deps;
    return new Hono<AppEnv>()
        .use(requireAdmin)
        .get(
            '/users',
            defineHandler({ response: adminUsersSchema })(() => listUsers(db).map(toAdminUser)),
        )
        .post(
            '/invites',
            defineHandler({ json: inviteRequestSchema, response: accountLinkSchema })(
                (c, { json: { role } }) => {
                    const link = atomically(db, () =>
                        createAccountLink(db, config, {
                            kind: 'invite',
                            role,
                            createdBy: currentAdmin(c, deps).id,
                        }),
                    );
                    c.status(201);
                    return link;
                },
            ),
        )
        .post(
            '/users/:id/reset-link',
            defineHandler({ param: idParam, response: accountLinkSchema })((c, { param }) => {
                const user = findUserById(db, param.id);
                if (!user) throw notFound();
                if (!isActive(user))
                    throw apiError(409, 'account_disabled', 'This account is disabled.');
                const link = createAccountLink(db, config, { kind: 'reset', userId: user.id });
                c.status(201);
                return link;
            }),
        )
        .patch(
            '/users/:id',
            defineHandler({
                param: idParam,
                json: updateUserRequestSchema,
                response: adminUserSchema,
            })((c, { param, json: changes }) => {
                const updated = atomically(db, () =>
                    changeUser(db, currentAdmin(c, deps).id, param.id, changes),
                );
                return toAdminUser(updated);
            }),
        );
}
