/**
 * The upgrade that starts keeping the operator's yes (production sweep, phase 2: Frank, 2026-11-16, the operator's
 * yes to every use that bills is recorded). Once, it records a yes (`by: upgrade`) for every account's use that is
 * automatic now, billing or not, and sets `accountYesSince`; from then on a use that bills is automatic only with a
 * recorded yes (canon `placeWithOperatorYes`). So no instance changes at the upgrade: what ran by itself still does,
 * and what waited still waits.
 *
 * Not a migration with a marker in 1p.db: the records live in the credential store, which an older image keeps as
 * foreign keys and an import can replace, so the step asks the store itself. A store with `accountYesSince` is done; a
 * store without it, a fresh instance's included, is recorded now. Run at boot, after the keys already connected are
 * placed (routable-keys-notice.ts), through the store's locked writer. It swallows its own failures: until it runs, the
 * places alone answer, as before.
 */

import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import { writeYesInStore, yesRecord } from "./account-yes.js";
import { resolveAuthStorePath } from "./paths.js";
import {
  billingPhraseOfStoredProfile,
  readAccountPlace,
  readAccountYes,
  servedKindsOfStoredProfile,
} from "./routability.js";
import {
  hasAccountPlacesMigrationMarker,
  hasAuthStoreSidecar,
  isStoreStripped,
  type StrippedStoreGuardContext,
} from "./store-sidecar.js";
import { updateAuthProfileStoreWithLock } from "./store.js";
import type { AuthProfileStore } from "./types.js";

/** The event the upgrade logs once, for a log sweep and the test that asserts it. */
export const ACCOUNT_YES_RECORDED_EVENT = "account-yes-recorded";

/** What the upgrade recorded: how many uses, and which, as `provider:kind` (no account ids). */
export type AccountYesUpgrade = { uses: string[]; since: number };

/**
 * Record a yes for every use automatic now, in the store in hand, and start keeping them. Undefined when the store
 * already keeps them. An account in `chatStaysOff` gets no yes for chat: its place there is off and isn't saved yet.
 * Pure over the store: the boot step below holds the lock.
 */
export function recordYesInStore(
  store: AuthProfileStore,
  now: number,
  guard?: StrippedStoreGuardContext,
  chatStaysOff?: ReadonlySet<string>,
): AccountYesUpgrade | undefined {
  if (store.accountYesSince !== undefined) {
    return undefined;
  }
  if (guard && isStoreStripped(store, guard)) {
    return undefined;
  }
  const uses: string[] = [];
  for (const [profileId, credential] of Object.entries(store.profiles ?? {})) {
    const phrase = billingPhraseOfStoredProfile(store, profileId);
    for (const kind of servedKindsOfStoredProfile(store, profileId)) {
      // Read before the records are kept: the place alone answers, as it did before the upgrade.
      if (readAccountPlace(store, profileId, kind) === "not_routable" || readAccountYes(store, profileId, kind)) {
        continue;
      }
      if (kind === "chat" && chatStaysOff?.has(profileId)) {
        continue;
      }
      writeYesInStore(store, profileId, kind, yesRecord({ via: "upgrade", now }, phrase));
      uses.push(`${credential.provider}:${kind}`);
    }
  }
  store.accountYesSince = now;
  return { uses, since: now };
}

/**
 * The boot step: record once, through the locked writer. Returns what it recorded, or undefined when done before or
 * when it could not run. A store it cannot read is never written (the writer refuses), and the step says so once, at
 * warn: until a later boot records, the places alone answer, as before.
 */
export async function recordYesForAutomaticUses(
  params: {
    agentDir?: string;
    now?: number;
    /** Accounts the step before placed out of chat but could not save (`placeExistingKeys`). */
    chatStaysOff?: ReadonlySet<string>;
    hasPlacesMigrationMarker?: () => boolean;
    log?: { info: (message: string) => void; warn: (message: string) => void };
  } = {},
): Promise<AccountYesUpgrade | undefined> {
  let recorded: AccountYesUpgrade | undefined;
  let read = false;
  let skippedStripped = false;
  const agentDir = params.agentDir ?? resolvePlayerOneCodingAgentDir();
  const authPath = resolveAuthStorePath(agentDir);
  const checkPlacesMarker = params.hasPlacesMigrationMarker ?? hasAccountPlacesMigrationMarker;
  try {
    await updateAuthProfileStoreWithLock({
      // The main store: the records are the instance's, as the place writers' are.
      agentDir,
      updater: (store) => {
        read = true;
        const guard: StrippedStoreGuardContext = {
          hasSidecar: hasAuthStoreSidecar(authPath),
          hasPlacesMigrationMarker: checkPlacesMarker(),
        };
        if (store.accountYesSince === undefined && isStoreStripped(store, guard)) {
          skippedStripped = true;
          return false;
        }
        recorded = recordYesInStore(store, params.now ?? Date.now(), guard, params.chatStaysOff);
        return recorded !== undefined;
      },
    });
    if (!read) {
      params.log?.warn(`evt=${ACCOUNT_YES_RECORDED_EVENT}-skipped reason=store_unreadable`);
      return undefined;
    }
    if (skippedStripped) {
      params.log?.warn(`evt=${ACCOUNT_YES_RECORDED_EVENT}-skipped reason=store_stripped`);
      return undefined;
    }
    if (recorded) {
      const which = [...new Set(recorded.uses)];
      params.log?.info(
        `evt=${ACCOUNT_YES_RECORDED_EVENT} uses=${recorded.uses.length}${which.length > 0 ? ` which=${which.join(",")}` : ""}`,
      );
    }
    return recorded;
  } catch (err) {
    params.log?.warn(
      `evt=${ACCOUNT_YES_RECORDED_EVENT}-skipped reason=${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
}
