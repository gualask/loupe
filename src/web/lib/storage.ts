// Every item Loupe stores is named under this prefix, apart from other apps on the same origin.
const NAMESPACE = 'loupe:';
// Locks use the fully qualified name of the item they protect.
export const storageKey = (name: string) => NAMESPACE + name;

// localStorage can be unavailable (private windows, blocked site data); Loupe then keeps
// working without remembering anything.
export const storage = {
    get(name: string) {
        try {
            return localStorage.getItem(storageKey(name));
        } catch {
            return null;
        }
    },
    set(name: string, value: string) {
        try {
            localStorage.setItem(storageKey(name), value);
            return true;
        } catch {
            return false;
        }
    },
    /** Names of the stored items starting with `prefix`. */
    names(prefix: string) {
        try {
            return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
                .filter((name): name is string => !!name?.startsWith(storageKey(prefix)))
                .map((name) => name.slice(NAMESPACE.length));
        } catch {
            return [];
        }
    },
    remove(name: string) {
        try {
            localStorage.removeItem(storageKey(name));
        } catch {
            // Nothing to remove.
        }
    },
    /** Observe another tab writing this item. Read the current value in the callback. */
    watch(name: string, changed: () => void) {
        const listen = (event: StorageEvent) => {
            if (event.key === storageKey(name) && event.newValue !== null) changed();
        };
        addEventListener('storage', listen);
        return () => removeEventListener('storage', listen);
    },
    /** Observe new items from another tab, including submissions started after this page opened. */
    watchAdded(prefix: string, added: (name: string) => void, signal: AbortSignal) {
        globalThis.addEventListener?.(
            'storage',
            (event) => {
                if (
                    event.oldValue === null &&
                    event.newValue !== null &&
                    event.key?.startsWith(storageKey(prefix))
                ) {
                    added(event.key.slice(NAMESPACE.length));
                }
            },
            { signal },
        );
    },
};
