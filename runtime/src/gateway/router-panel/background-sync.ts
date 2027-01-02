/**
 * Low-rate background router management read (T-1203).
 *
 * Keeps idle installs in sync when accounts are added, renamed, or removed in
 * CLIProxyAPI outside Arc's panel (CLIProxyAPI's own management page, CLI login,
 * or device/local-callback OAuth flows).
 *
 * - Runs on the gateway's sequential maintenance scheduler: every router every 10 minutes, and every minute those whose
 *   list is being re-read after a start (`isRereadingRouter`). A minute with none of them reads the store only.
 * - Reads `providers.db` only; never scans ports, networks, or filesystems.
 * - Does nothing at all when no router is connected.
 * - Reuses `syncRouterProviderBackground` (same discovery -> auto-name -> derived
 *   accounts sync path as Refresh, so new accounts land switched off per D-1130
 *   and placement is never moved), while respecting single-flight, the 5-minute
 *   read floor, the 401/403 ban hold, and last-good-view preservation on failure.
 */

import {
  resolveVirtualAccountAdapterForProvider,
  syncAdapterAccounts,
} from "../../agents/auth-profiles/adapter-sync.js";
import {
  isDiscoverableProvider,
  isRereadingRouter,
  syncRouterProviderBackground,
} from "../../agents/providers/discovery-cache.js";
import { type ProviderRecord, readProviders } from "../../agents/providers/store.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { MaintenanceJob } from "../maintenance-scheduler.js";
import { isCliProxyProviderRecord, normalizeRouterUpstreamRootUrl, resolveEnabledRouterTarget } from "./config.js";

const log = createSubsystemLogger("router-background-sync");

export const ROUTER_BACKGROUND_SYNC_JOB = "router-account-sync";
export const ROUTER_BACKGROUND_SYNC_INTERVAL_MS = 10 * 60_000;
export const ROUTER_REREAD_INTERVAL_MS = 60_000;
/** Covers `/v1/models` + 15 s management read + naming/sync across multiple routers without tripping the 30 s default. */
export const ROUTER_BACKGROUND_SYNC_CEILING_MS = 2 * 60_000;

export type RouterBackgroundSyncResult = {
  routers: number;
  synced: number;
  skipped: number;
  failed: number;
  failedIds: string[];
};

export interface RouterBackgroundSyncDeps {
  listRouterIds?: () => string[];
  syncRouter?: (providerId: string) => Promise<{ read: "ok" | "failed" | "skipped" }>;
}

/**
 * Connected adapter/router connections eligible for background account sync:
 * every enabled row in `providers.db` that either maps to a registered
 * `VirtualAccountAdapter` (with a valid upstream root) or is a discoverable
 * CLIProxyAPI router with a linked management key. Reads the store only; never scans.
 */
export function listConnectedRouterIds(readProvidersFn: () => ProviderRecord[] = readProviders): string[] {
  let records: ProviderRecord[];
  try {
    records = readProvidersFn();
  } catch {
    return [];
  }
  const ids: string[] = [];
  for (const rec of records) {
    if (!rec.enabled) {
      continue;
    }
    if (isDiscoverableProvider(rec) && resolveEnabledRouterTarget(rec.id, () => rec)) {
      ids.push(rec.id);
      continue;
    }
    // Generalized VirtualAccountAdapter connections (non-CLIProxyAPI or registered adapter plugins).
    if (
      !isCliProxyProviderRecord(rec) &&
      resolveVirtualAccountAdapterForProvider(rec.id, rec) &&
      normalizeRouterUpstreamRootUrl(rec.baseUrl)
    ) {
      ids.push(rec.id);
    }
  }
  return ids;
}

async function defaultSyncConnection(id: string): Promise<{ read: "ok" | "failed" | "skipped" }> {
  const records = (() => {
    try {
      return readProviders();
    } catch {
      return [];
    }
  })();
  const rec = records.find((entry) => entry.id === id);
  if (rec && !isCliProxyProviderRecord(rec)) {
    const adapter = resolveVirtualAccountAdapterForProvider(rec.id, rec);
    if (adapter) {
      const result = await syncAdapterAccounts({ provider: rec.id, adapter });
      return { read: result ? "ok" : "failed" };
    }
  }
  return await syncRouterProviderBackground(id);
}

let inFlightPass: Promise<RouterBackgroundSyncResult> | null = null;

/**
 * One background pass over every connected router, sequentially and single-flight.
 * When no router is connected, returns immediately without touching discovery, Vault,
 * or the network. A failed read on one router never blocks another and never throws.
 */
export function runRouterBackgroundSync(deps: RouterBackgroundSyncDeps = {}): Promise<RouterBackgroundSyncResult> {
  if (inFlightPass) {
    return inFlightPass;
  }
  const listIds = deps.listRouterIds ?? (() => listConnectedRouterIds());
  const syncOne = deps.syncRouter ?? ((id: string) => defaultSyncConnection(id));

  const pass = (async (): Promise<RouterBackgroundSyncResult> => {
    const routerIds = listIds();
    if (routerIds.length === 0) {
      return { routers: 0, synced: 0, skipped: 0, failed: 0, failedIds: [] };
    }
    let synced = 0;
    let skipped = 0;
    let failed = 0;
    const failedIds: string[] = [];
    for (const id of routerIds) {
      try {
        const outcome = await syncOne(id);
        if (outcome.read === "ok") {
          synced += 1;
        } else if (outcome.read === "skipped") {
          skipped += 1;
        } else {
          failed += 1;
          failedIds.push(id);
          log.warn(`evt=router_background_sync_failed instanceId=${id}`);
        }
      } catch (err) {
        failed += 1;
        failedIds.push(id);
        log.warn(
          `evt=router_background_sync_error instanceId=${id} err=${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return { routers: routerIds.length, synced, skipped, failed, failedIds };
  })();

  inFlightPass = pass;
  void pass.finally(() => {
    if (inFlightPass === pass) {
      inFlightPass = null;
    }
  });
  return pass;
}

/** Test isolation only. */
export function resetRouterBackgroundSyncForTests(): void {
  inFlightPass = null;
}

/** Maintenance job for the gateway's sequential scheduler (`gateway/server-maintenance.ts`). */
export function routerBackgroundSyncJob(deps?: RouterBackgroundSyncDeps): MaintenanceJob {
  let minutes = 0;
  return {
    name: ROUTER_BACKGROUND_SYNC_JOB,
    label: "Router account check",
    description:
      "Checks connected routers for new or changed accounts and models: every minute for ten minutes after a start or a change, then every 10 minutes. Does nothing when no router is connected.",
    intervalMs: ROUTER_REREAD_INTERVAL_MS,
    ceilingMs: ROUTER_BACKGROUND_SYNC_CEILING_MS,
    run: async ({ requested }) => {
      minutes += 1;
      const everyRouter = requested || minutes % (ROUTER_BACKGROUND_SYNC_INTERVAL_MS / ROUTER_REREAD_INTERVAL_MS) === 0;
      const result = await runRouterBackgroundSync(
        everyRouter
          ? deps
          : { ...deps, listRouterIds: () => listConnectedRouterIds().filter((id) => isRereadingRouter(id)) },
      );
      if (result.failedIds.length > 0) {
        throw new Error(`router account sync failed for: ${result.failedIds.join(", ")}`);
      }
    },
  };
}
