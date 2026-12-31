import { type Context, Hono } from 'hono';
import { z } from 'zod';
import {
    accountRequestSchema,
    accountTokenInfoSchema,
    loginRequestSchema,
    resetRequestSchema,
    userSchema,
} from '../../shared/api/auth.ts';
import {
    checkCredentials,
    credentialsStillValid,
    describeAccountToken,
    redeemAccountLink,
    redeemResetLink,
    toUser,
} from '../auth/accounts.ts';
import { endSession, signedInUser, startSession } from '../auth/session.ts';
import { atomically, type Db } from '../db/client.ts';
import { apiError, defineHandler, parseJson } from '../http.ts';
import { createWindowLimiter } from '../rate-limit.ts';
import type { AppDeps, AppEnv } from '../types.ts';

const tokenParam = z.object({ token: z.string() });

export function authRoutes(deps: AppDeps) {
    const { db } = deps;
    // Keyed by username: behind a reverse proxy every client may share the same address. Every
    // attempt counts until one succeeds, which also counts attempts sent in parallel.
    const loginAttempts = createWindowLimiter({ max: 10, windowMs: 15 * 60 * 1000 });

    return new Hono<AppEnv>()
        .post(
            '/login',
            defineHandler({ json: loginRequestSchema, response: userSchema })(
                async (c, { json: { username, password } }) => {
                    if (!loginAttempts.take(username)) {
                        throw apiError(
                            429,
                            'too_many_attempts',
                            'Too many failed attempts, retry later.',
                        );
                    }
                    const user = await checkCredentials(db, username, password);
                    const invalid = () =>
                        apiError(401, 'invalid_credentials', 'Wrong username or password.');
                    if (!user) throw invalid();
                    atomically(db, () => {
                        if (!credentialsStillValid(db, user)) throw invalid();
                        startSession(c, deps, user.id);
                    });
                    loginAttempts.reset(username);
                    return toUser(user);
                },
            ),
        )
        .post('/logout', (c) => {
            endSession(c, deps);
            return c.body(null, 204);
        })
        .get(
            '/me',
            defineHandler({ response: userSchema })((c) => toUser(signedInUser(c))),
        )
        .get(
            '/tokens/:token',
            defineHandler({ param: tokenParam, response: accountTokenInfoSchema })((_, { param }) =>
                describeAccountToken(db, param.token),
            ),
        )
        .post(
            '/tokens/:token',
            defineHandler({ param: tokenParam, response: userSchema })(
                async (c, { param: { token } }) => {
                    const user = await redeemToken(c, db, token);
                    startSession(c, deps, user.id);
                    return toUser(user);
                },
            ),
        );
}

async function redeemToken(c: Context<AppEnv>, db: Db, token: string) {
    if (describeAccountToken(db, token).kind === 'reset') {
        return redeemResetLink(db, token, await parseJson(c, resetRequestSchema));
    }
    return redeemAccountLink(db, token, await parseJson(c, accountRequestSchema));
}
