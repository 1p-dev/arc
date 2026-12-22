import fs from "node:fs";
import path from "node:path";
import { ACCOUNT_USE_BY_UPGRADE, type AccountUseSetting } from "../../canon/account-use.js";
import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import { accountUse, setAccountUse } from "./account-use.js";
import { writeYesInStore, yesRecord } from "./account-yes.js";
import { resolveAuthStorePath, resolveCanonicalAuthStorePath } from "./paths.js";
import {
  billingPhraseOfStoredProfile,
  readAccountYes,
  servedKindsOfStoredProfile,
  storedProfileCanBill,
} from "./routability.js";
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
 * Settle the `accountYes` / `accountYesSince` decision on a stripped store with
 * no sidecar and no prior restart, ending in the exact state "restarted + undo"
 * produces under the 7 Dec ruling:
 * - `accountYesSince` is set so yeses are enforced from this boot forward;
 * - chat on billing accounts gets NO yes, so it waits for the operator;
 * - non-chat kinds (and non-billing accounts) keep working.
 *
 * Writing this decision at boot heal prevents a subsequent unrelated locked save
 * (which stamps `arcFormat`) from letting `recordYesForAutomaticUses` re-approve
 * paid chat.
 */
export function settleStrippedStoreYesDecision(store: AuthProfileStore, now: number): boolean {
  if (store.accountYesSince !== undefined) {
    return false;
  }
  for (const profileId of Object.keys(store.profiles ?? {})) {
    const canBill = storedProfileCanBill(store, profileId);
    const phrase = billingPhraseOfStoredProfile(store, profileId);
    for (const kind of servedKindsOfStoredProfile(store, profileId)) {
      if (kind === "chat" && canBill) {
        continue;
      }
      if (readAccountYes(store, profileId, kind)) {
        continue;
      }
      writeYesInStore(store, profileId, kind, yesRecord({ via: "upgrade", now }, phrase));
    }
  }
  store.accountYesSince = now;
  return true;
}

/**
 * Settle the `accountUse` / `accountUseSince` decision on a stripped store with
 * no sidecar so an intervening save cannot let `recordAccountUsesAtUpgrade`
 * approve paid unattended use:
 * - `arc` stays off where the provider default is off;
 * - `others` is set off on billing accounts (and kept on for non-billing accounts
 *   whose default is off);
 * - `unattended` is NEVER stamped `allowed: true` on a billing account (it waits
 *   for the operator), while non-billing accounts whose default is off keep working.
 */
export function settleStrippedStoreAccountUseDecision(store: AuthProfileStore, now: number): boolean {
  if (store.accountUseSince !== undefined) {
    return false;
  }
  const at = new Date(now).toISOString();
  const record = (allowed: boolean): AccountUseSetting => ({ allowed, by: ACCOUNT_USE_BY_UPGRADE, at });
  for (const profileId of Object.keys(store.profiles ?? {})) {
    const canBill = storedProfileCanBill(store, profileId);
    const arc = accountUse(store, profileId, "arc");
    if (arc && !arc.setting && arc.default === "off") {
      setAccountUse(store, profileId, "arc", record(false));
    }
    const unattended = accountUse(store, profileId, "unattended");
    if (!canBill && unattended && !unattended.setting && unattended.default === "off") {
      setAccountUse(store, profileId, "unattended", record(true));
    }
    const others = accountUse(store, profileId, "others");
    if (others && !others.setting) {
      if (canBill) {
        setAccountUse(store, profileId, "others", record(false));
      } else if (others.default === "off") {
        setAccountUse(store, profileId, "others", record(true));
      }
    }
  }
  store.accountUseSince = now;
  return true;
}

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
 * Revert ONLY `unattendedUse` `allowed: true` stamps written `by: "upgrade"` at
 * `store.accountUseSince` on billing accounts when a stripped store was restarted
 * on an older build before this fix shipped. Never touches operator settings or
 * non-billing accounts.
 */
export function undoStrippedUnattendedBillingStampsInStore(store: AuthProfileStore): number {
  const since = store.accountUseSince;
  if (since === undefined || !store.unattendedUse) {
    return 0;
  }
  const stampIso = new Date(since).toISOString();
  let dropped = 0;
  for (const [profileId, setting] of Object.entries(store.unattendedUse)) {
    if (!setting || setting.allowed !== true || setting.by !== ACCOUNT_USE_BY_UPGRADE || setting.at !== stampIso) {
      continue;
    }
    if (!storedProfileCanBill(store, profileId)) {
      continue;
    }
    delete store.unattendedUse[profileId];
    dropped += 1;
  }
  if (dropped > 0 && Object.keys(store.unattendedUse).length === 0) {
    store.unattendedUse = undefined;
  }
  return dropped;
}

/**
 * Inspect and, when needed, heal one auth-profile store under its lock.
 *
 * Fast path: if the store is absent, unreadable, empty, already carries
 * `arcFormat`, or has neither a sidecar nor the places-migration marker,
 * returns without taking the lock or writing anything.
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
  const rawProfiles =
    rawRecord?.profiles && typeof rawRecord.profiles === "object" && !Array.isArray(rawRecord.profiles)
      ? (rawRecord.profiles as Record<string, unknown>)
      : undefined;
  // Never put old settings back onto an empty/reset store.
  if (!rawProfiles || Object.keys(rawProfiles).length === 0) {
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

      if (Object.keys(store.profiles ?? {}).length === 0) {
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

      if (store.accountYesSince === undefined) {
        // Stripped without a sidecar and not restarted yet: settle both the yes
        // and account-use decisions right here and persist (stamping `arcFormat`
        // and sidecar), so chat on paying accounts waits for the operator immediately
        // and an unrelated save before boot steps can never re-approve paid use.
        const settledYes = settleStrippedStoreYesDecision(store, now);
        const settledUse = settleStrippedStoreAccountUseDecision(store, now);
        noSidecarEvent = {
          kind: "stripped_no_sidecar",
          detectedAt: now,
          signature: "no-sidecar:unrestarted",
          droppedChatBillingStamps: 0,
        };
        return settledYes || settledUse;
      }

      // Stripped without a sidecar and already restarted on an older shipped build:
      // revert only the chat-billing upgrade stamps from that restart (plus any
      // unattended-billing upgrade stamps or unsettled account-use state).
      droppedChatBillingStamps = undoStrippedChatBillingStampsInStore(store);
      const accountUseChanged =
        store.accountUseSince === undefined
          ? settleStrippedStoreAccountUseDecision(store, now)
          : undoStrippedUnattendedBillingStampsInStore(store) > 0;
      noSidecarEvent = {
        kind: "stripped_no_sidecar",
        detectedAt: now,
        signature: `no-sidecar:${store.accountYesSince}`,
        droppedChatBillingStamps,
      };
      return droppedChatBillingStamps > 0 || accountUseChanged;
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
