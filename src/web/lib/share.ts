import { contentPath } from '../../shared/api/paths.ts';
import type { Mockup } from '../../shared/api/projects.ts';

/** Use the server's review path on the current origin, including in development. */
export function reviewSpaceHref({ shareUrl }: Mockup, viewerId?: string) {
    const path = new URL(shareUrl).pathname.replace(/^\/+/, '/');
    return viewerId ? `${path}?viewer=${encodeURIComponent(viewerId)}` : path;
}

/** The sandboxed document of a mockup's current version. */
export const mockupContentSrc = (mockup: Mockup) => contentPath(reviewSpaceHref(mockup));
