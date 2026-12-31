// Shared network backoff. Each operation decides when to wait, reset, or stop.
export const INITIAL_RETRY_MS = 1000;
export const MAX_RETRY_MS = 30_000;

export function nextRetryDelay(delay: number) {
    return Math.min(delay * 2, MAX_RETRY_MS);
}
