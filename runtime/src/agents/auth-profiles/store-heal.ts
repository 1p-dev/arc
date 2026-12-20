import fs from "node:fs";
import path from "node:path";
import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import { resolveAuthStorePath, resolveCanonicalAuthStorePath } from "./paths.js";
import { storedProfileCanBill } from "./routability.js";
import {
  coerceArcFormat,
  hasAccountPlacesMigrationMarker,
  hasAuthStoreSidecar,
  isStrippedStoreWithoutSidecar,
  recordStoreHealEvent,
  type StoreHealEvent,
} from "./store-sidecar.js";
import { readAuthStoreFileStrict, updateAuthProfileStoreWithLock } from "./store.js";
import type { AuthProfileStore } from "./types.js";

export type BootStoreHealLogger = {
  info?: (message: string) => void;
  warn?: (message: string) => void;
};

export type StoreHealPathOutcome =
  | { status: "absent" | "unreadable" | "clean" }
  | { status: "healed_from_sidecar" }
  | { status: "stripped_no_sidecar"; droppedChatBillingStamps: number };

/**
 * Revert ONLY chat billing `by: "upgrade"` yeses stamped at `store.accountYesSince`
 * (the exact boot that ran `recordYesInStore` on a stripped store before this fix
 * shipped). Never touches `by: "operator"` yeses, older/different-timestamp yeses,
 * non-chat kinds, or non-billing accounts.
 */
export function undoStrippedChatBillingStampsInStore(store: AuthProfileStore): number {
  const since = store.accountYesSince;
  if (since === undefined || !store.accountYes) {
    return 0;
  }
  let dropped = 0;
  for (const [profileId, kindMap] of Object.entries(store.accountYes)) {
    const chatYes = kindMap?.chat;
    if (!chatYes) {
      continue;
    }
    if (chatYes.by !== "upgrade" || chatYes.via !== "upgrade" || chatYes.at !== since) {
      continue;
    }
    if (!storedProfileCanBill(store, profileId)) {
      continue;
    }
    delete kindMap.chat;
    dropped += 1;
    if (Object.keys(kindMap).length === 0) {
      delete store.accountYes[profileId];
    }
  }
  if (dropped > 0 && Object.keys(store.accountYes).length === 0) {
    store.accountYes = undefined;
  }
  return dropped;
}

/**
 * Inspect and, when needed, heal one auth-profile store under its lock.
 *
 * Fast path: if the store is absent, unreadable, already carries `arcFormat`,
 * or has neither a sidecar nor the places-migration marker, returns without
 * taking the lock or writing anything.
 */
export async function healAuthProfileStoreAtPath(
  params: {
    agentDir?: string;
    now?: number;
    hasPlacesMigrationMarker?: () => boolean;
    log?: BootStoreHealLogger;
  } = {},
): Promise<StoreHealPathOutcome> {
  const authPath = resolveAuthStorePath(params.agentDir);
  const initialRead = readAuthStoreFileStrict(authPath);
  if (initialRead.kind === "absent") {
    return { status: "absent" };
  }
  if (initialRead.kind === "unreadable") {
    return { status: "unreadable" };
  }
  const rawRecord =
    initialRead.raw && typeof initialRead.raw === "object" ? (initialRead.raw as Record<string, unknown>) : undefined;
  if (coerceArcFormat(rawRecord?.arcFormat) !== undefined) {
    return { status: "clean" };
  }

  const checkPlacesMarker = params.hasPlacesMigrationMarker ?? hasAccountPlacesMigrationMarker;
  const sidecarPresentBeforeLock = hasAuthStoreSidecar(authPath);
  const placesMarkerPresent = checkPlacesMarker();
  if (!sidecarPresentBeforeLock && !placesMarkerPresent) {
    return { status: "clean" };
  }

  const now = params.now ?? Date.now();
  let healedFromSidecar = false;
  let noSidecarEvent: StoreHealEvent | undefined;
  let droppedChatBillingStamps = 0;

  const result = await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    loadMode: "canonical-no-external-sync",
    updater: (store) => {
      // If `loadAuthProfileStoreForAgentDetailed` healed the store from its
      // sidecar under the lock, `arcFormat` is already stamped and
      // `persistOnMutation` will save it and emit the `restored` event.
      if (store.arcFormat !== undefined) {
        if (sidecarPresentBeforeLock) {
          healedFromSidecar = true;
        }
        return false;
      }

      const hasSidecarNow = hasAuthStoreSidecar(authPath);
      if (
        !isStrippedStoreWithoutSidecar(store, {
          hasSidecar: hasSidecarNow,
          hasPlacesMigrationMarker: placesMarkerPresent,
        })
      ) {
        return false;
      }

      if (store.accountYesSince !== undefined) {
        droppedChatBillingStamps = undoStrippedChatBillingStampsInStore(store);
        noSidecarEvent = {
          kind: "stripped_no_sidecar",
          detectedAt: now,
          signature: `no-sidecar:${store.accountYesSince}`,
          droppedChatBillingStamps,
        };
        // Persist only when chat-billing upgrade stamps were actually reverted.
        return droppedChatBillingStamps > 0;
      }

      // Stripped without a sidecar and not restarted yet: write nothing so
      // `recordYesInStore` and `recordAccountUsesInStore` keep seeing a
      // stripped store and skip stamping.
      noSidecarEvent = {
        kind: "stripped_no_sidecar",
        detectedAt: now,
        signature: "no-sidecar:unrestarted",
        droppedChatBillingStamps: 0,
      };
      return false;
    },
  });

  if (result === null) {
    return { status: "unreadable" };
  }
  if (healedFromSidecar) {
    return { status: "healed_from_sidecar" };
  }
  if (noSidecarEvent) {
    params.log?.warn?.(`evt=auth_store_stripped_no_sidecar droppedChatBillingStamps=${droppedChatBillingStamps}`);
    recordStoreHealEvent(noSidecarEvent);
    return { status: "stripped_no_sidecar", droppedChatBillingStamps };
  }
  return { status: "clean" };
}

function realpathOrResolve(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

/**
 * Boot-time store heal step, awaited before `prepareGatewayStartupConfig` so
 * restored machine sign-ins and Arc sections are on disk before the frozen
 * secrets snapshot and before the `account-yes` / `account-use` boot steps.
 * Never throws.
 */
export async function healAuthProfileStoresAtBoot(
  params: {
    now?: number;
    hasPlacesMigrationMarker?: () => boolean;
    log?: BootStoreHealLogger;
  } = {},
): Promise<StoreHealPathOutcome[]> {
  const outcomes: StoreHealPathOutcome[] = [];
  const visited = new Set<string>();
  const candidateAgentDirs: Array<string | undefined> = [undefined];
  const codingAgentDir = resolvePlayerOneCodingAgentDir();
  if (codingAgentDir) {
    candidateAgentDirs.push(codingAgentDir);
  }
  const canonicalDir = path.dirname(resolveCanonicalAuthStorePath());
  candidateAgentDirs.push(canonicalDir);

  for (const agentDir of candidateAgentDirs) {
    try {
      const authPath = resolveAuthStorePath(agentDir);
      const key = realpathOrResolve(authPath);
      if (visited.has(key)) {
        continue;
      }
      visited.add(key);
      outcomes.push(
        await healAuthProfileStoreAtPath({
          agentDir,
          now: params.now,
          hasPlacesMigrationMarker: params.hasPlacesMigrationMarker,
          log: params.log,
        }),
      );
    } catch (err) {
      params.log?.warn?.(`evt=auth_store_boot_heal_failed error=${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return outcomes;
}
