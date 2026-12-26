import fs from "node:fs";
import { AUTH_STORE_VERSION, log } from "./constants.js";
import { resolveAuthStorePath } from "./paths.js";
import {
  coerceArcFormat,
  healStrippedStoreFromSidecar,
  readAuthStoreSidecar,
  recordStoreHealEvent,
  type StoreHealEvent,
  writeAuthStoreWithSidecarAsync,
} from "./store-sidecar.js";
import {
  coerceAccountKindPlaces,
  coerceAccountPlace,
  coerceAccountYes,
  coerceAccountUse,
  coerceAccountYesSince,
  coerceAgentUse,
  coerceOwnerBilling,
  collectForeignStoreKeys,
  clearRuntimeAuthProfileStoreSnapshots,
  readAuthStoreFileStrict,
  withAuthProfileStoreLock,
} from "./store.js";
import type { AuthProfileCredential, AuthProfileStore, ProfileUsageStats } from "./types.js";

function coerceAuthProfileStore(raw: unknown): AuthProfileStore {
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const profiles =
    record.profiles && typeof record.profiles === "object" && !Array.isArray(record.profiles)
      ? { ...(record.profiles as Record<string, AuthProfileCredential>) }
      : {};
  const order =
    record.order && typeof record.order === "object" && !Array.isArray(record.order)
      ? (record.order as Record<string, string[]>)
      : undefined;
  const lastGood =
    record.lastGood && typeof record.lastGood === "object" && !Array.isArray(record.lastGood)
      ? (record.lastGood as Record<string, string>)
      : undefined;
  const usageStats =
    record.usageStats && typeof record.usageStats === "object" && !Array.isArray(record.usageStats)
      ? (record.usageStats as Record<string, ProfileUsageStats>)
      : undefined;
  const operatorDisabled =
    record.operatorDisabled && typeof record.operatorDisabled === "object" && !Array.isArray(record.operatorDisabled)
      ? (record.operatorDisabled as AuthProfileStore["operatorDisabled"])
      : undefined;
  const accountPlace = coerceAccountPlace(record.accountPlace);
  const accountKindPlaces = coerceAccountKindPlaces(record.accountKindPlaces);
  const accountYes = coerceAccountYes(record.accountYes);
  const accountYesSince = coerceAccountYesSince(record.accountYesSince);
  const agentUse = coerceAgentUse(record.agentUse);
  const arcUse = coerceAccountUse(record.arcUse);
  const unattendedUse = coerceAccountUse(record.unattendedUse);
  const othersUse = coerceAccountUse(record.othersUse);
  const accountUseSince = coerceAccountYesSince(record.accountUseSince);
  const ownerBilling = coerceOwnerBilling(record.ownerBilling);
  const arcFormat = coerceArcFormat(record.arcFormat);

  return {
    // Plugin-owned keys (e.g. `accounts`) ride along so the upsert save
    // doesn't strip them -- see collectForeignStoreKeys in store.ts.
    ...collectForeignStoreKeys(record),
    version:
      typeof record.version === "number" && Number.isFinite(record.version) ? record.version : AUTH_STORE_VERSION,
    ...(arcFormat !== undefined ? { arcFormat } : {}),
    profiles,
    ...(order ? { order } : {}),
    ...(lastGood ? { lastGood } : {}),
    ...(usageStats ? { usageStats } : {}),
    ...(operatorDisabled ? { operatorDisabled } : {}),
    ...(accountPlace ? { accountPlace } : {}),
    ...(accountKindPlaces ? { accountKindPlaces } : {}),
    ...(accountYes ? { accountYes } : {}),
    ...(accountYesSince !== undefined ? { accountYesSince } : {}),
    ...(agentUse ? { agentUse } : {}),
    ...(arcUse ? { arcUse } : {}),
    ...(unattendedUse ? { unattendedUse } : {}),
    ...(othersUse ? { othersUse } : {}),
    ...(accountUseSince !== undefined ? { accountUseSince } : {}),
    ...(ownerBilling ? { ownerBilling } : {}),
  };
}

export async function upsertAuthProfileWithLock(params: {
  profileId: string;
  credential: AuthProfileCredential;
  agentDir?: string;
}): Promise<AuthProfileStore | null> {
  const authPath = resolveAuthStorePath(params.agentDir);

  try {
    const updated = await withAuthProfileStoreLock({
      agentDir: params.agentDir,
      task: async () => {
        const read = readAuthStoreFileStrict(authPath);
        if (read.kind === "unreadable") {
          // The file exists but cannot be read/parsed. Coercing it would yield an
          // EMPTY store, and saveJsonFileAtomic would then drop every existing
          // profile -- the exact whole-store wipe we must never cause. Refuse the
          // upsert rather than clobber; the caller (login/refresh) sees null.
          log.error("refusing to upsert auth profile into an unreadable store (would drop existing profiles)", {
            path: authPath,
            code: read.code,
            detail: read.message,
            profileId: params.profileId,
          });
          return null;
        }
        const store = coerceAuthProfileStore(read.kind === "ok" ? read.raw : {});
        let healedEvent: StoreHealEvent | undefined;
        if (read.kind === "ok" && store.arcFormat === undefined) {
          const sidecar = readAuthStoreSidecar(authPath);
          if (sidecar) {
            let rewrittenAt: number | undefined;
            try {
              rewrittenAt = fs.statSync(authPath).mtimeMs;
            } catch {
              rewrittenAt = undefined;
            }
            healedEvent = healStrippedStoreFromSidecar(store, sidecar, Date.now(), rewrittenAt).event;
          }
        }
        store.profiles[params.profileId] = params.credential;
        const saved = await writeAuthStoreWithSidecarAsync(authPath, store);
        if (healedEvent) {
          recordStoreHealEvent(healedEvent);
        }
        // The running gateway reads the new account from disk, not from the snapshot frozen before it (#840).
        clearRuntimeAuthProfileStoreSnapshots();
        return saved;
      },
    });
    if (updated) {
      try {
        const { forgetRemovedAccounts } = await import("../routing/removed-accounts.js");
        forgetRemovedAccounts([params.profileId]);
      } catch {
        // Best-effort clear; run-time readers also verify the id is absent from store.profiles.
      }
    }
    return updated;
  } catch {
    return null;
  }
}
