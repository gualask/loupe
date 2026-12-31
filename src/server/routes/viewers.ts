import { Hono } from 'hono';
import {
    registeredViewerSchema,
    registerViewerRequestSchema,
    renameViewerRequestSchema,
    viewerSchema,
} from '../../shared/api/reviews.ts';
import { randomToken, sha256 } from '../auth/crypto.ts';
import { insertViewer, renameViewer } from '../db/viewers.ts';
import { apiError, defineHandler, notFound, parseJson } from '../http.ts';
import type { Hub } from '../review/hub.ts';
import { anonymousName } from '../review/names.ts';
import { viewerAuthor } from '../review/present.ts';
import type { ShareAccess } from '../review/share-access.ts';
import type { AppDeps, AppEnv } from '../types.ts';

/** Viewer registration and names on a share link, mounted under /api/s. */
export function viewerRoutes({ db, hub, access }: AppDeps & { hub: Hub; access: ShareAccess }) {
    return new Hono<AppEnv>()
        .post(
            '/:token/viewers',
            defineHandler({ response: registeredViewerSchema })(async (c) => {
                // The empty object requests an anonymous name, but a missing body is invalid.
                const input = await parseJson(c, registerViewerRequestSchema);
                const mockup = access.joiner(c);
                const key = randomToken();
                const viewer = insertViewer(db, {
                    mockupId: mockup.id,
                    keyHash: sha256(key),
                    displayName: input.displayName || anonymousName(),
                });
                c.status(201);
                return { key, viewer: viewerAuthor(viewer) };
            }),
        )
        .patch(
            '/:token/viewers/me',
            defineHandler({ json: renameViewerRequestSchema, response: viewerSchema })(
                (c, { json: input }) => {
                    const { row, actor } = access.writer(c);
                    if (actor.kind !== 'viewer') {
                        throw apiError(403, 'forbidden', 'Editors use the name of their account.');
                    }
                    const renamed = renameViewer(db, actor.viewer.id, input.displayName);
                    if (!renamed) throw notFound();
                    const viewer = viewerAuthor(renamed);
                    hub.updateParticipant(row.version.id, viewer);
                    hub.publish(row.version.id, { type: 'viewer', viewer });
                    return viewer;
                },
            ),
        );
}
