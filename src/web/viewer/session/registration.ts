import type { SharedMockup } from '../../../shared/api/projects.ts';
import type { RegisteredViewer } from '../../../shared/api/reviews.ts';
import { storage, storageKey } from '../../lib/storage.ts';
import { withTabLock } from '../tab-lock.ts';

/** First comment and first choice of name both enter the same registration. */
export function createRegistration({
    keyName,
    joined,
    mayAct,
    reconcileIdentity,
    register,
    defaultName,
    accept,
}: {
    keyName: string;
    joined: () => boolean;
    mayAct: () => boolean;
    reconcileIdentity: () => Promise<SharedMockup | undefined>;
    register: (name: string) => Promise<RegisteredViewer>;
    defaultName: () => string;
    accept: (result: RegisteredViewer, name: string) => void;
}) {
    let joining: Promise<void> | undefined;

    async function registerIfNeeded(chosenName?: string) {
        // Another tab may have registered while we waited for the lock.
        if (joined() || !mayAct()) return;
        const stored = storage.get(keyName);
        if (stored) {
            const checked = await reconcileIdentity();
            if (!checked || joined() || !mayAct()) return;
        }

        const displayName = chosenName ?? defaultName();
        const result = await register(displayName);
        // A suspended tab can lose its lease during the POST.
        if (joined()) return;
        const latest = storage.get(keyName);
        if (latest && latest !== stored) {
            const checked = await reconcileIdentity();
            if (!checked || joined()) return;
        }
        storage.set(keyName, result.key);
        accept(result, displayName);
    }

    return (chosenName?: string) => {
        if (joined()) return;
        joining ??= withTabLock(storageKey(keyName), () => registerIfNeeded(chosenName)).finally(
            () => {
                joining = undefined;
            },
        );
        return joining;
    };
}
