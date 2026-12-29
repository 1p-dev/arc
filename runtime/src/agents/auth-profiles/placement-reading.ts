/**
 * The usage reading the placer weighs an account by (`placer.ts`), from the snapshots the usage coordinator already
 * holds, and the read it asks for when it has none. The placer never adds a request of its own: an account it cannot
 * read is weighed pessimistically, and a non-forced read is asked of the coordinator in the background, which keeps
 * every provider's floor and backoff.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import { loadProviderUsageSummary, peekProviderUsageSnapshots } from "../../infra/provider-usage.load.js";
import { PROVIDER_USAGE_POLICIES } from "../../infra/provider-usage.orchestrator.js";
import { resolveUsageProviderId } from "../../infra/provider-usage.shared.js";
import type { ProviderUsageSnapshot, UsageWindow } from "../../infra/provider-usage.types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { reconcileProviderUsageCooldowns } from "../cooldown/reconcile.js";

const log = createSubsystemLogger("auth/placement");

export type PlacementReading = { windows: readonly UsageWindow[]; fresh: boolean };

/** A reading older than this many of its provider's normal refresh intervals is stale, whatever its flag says. */
const FRESH_INTERVALS = 2;
const DEFAULT_NORMAL_INTERVAL_MS = 10 * 60 * 1000;

/**
 * Pure. What a held snapshot gives the placer: its last good windows, and whether they are a current reading. Nothing
 * for an account never read, or read only as an error. Not fresh when flagged stale, when its last refresh failed, or
 * when its last good read is older than twice its provider's normal interval. A window that has reset since it was
 * read is empty now, whatever it read then.
 */
export function readingOf(snapshot: ProviderUsageSnapshot | undefined, now: number): PlacementReading | undefined {
  if (!snapshot || snapshot.windows.length === 0) {
    return undefined;
  }
  const interval = PROVIDER_USAGE_POLICIES[snapshot.provider]?.normalIntervalMs || DEFAULT_NORMAL_INTERVAL_MS;
  const fresh =
    snapshot.stale !== true &&
    !snapshot.refreshIssue &&
    snapshot.lastSuccessAt !== undefined &&
    now - snapshot.lastSuccessAt <= FRESH_INTERVALS * interval;
  const windows = snapshot.windows.map((w) =>
    w.resetAt !== undefined && w.resetAt <= now ? { ...w, usedPercent: 0 } : w,
  );
  return { windows, fresh };
}

/** The coordinator's held reading of one account, starting no read. */
export function heldReadingOf(profileId: string, now: number): PlacementReading | undefined {
  return readingOf(
    peekProviderUsageSnapshots(now).find((s) => s.profileId === profileId),
    now,
  );
}

/** At most one background read asked per provider in this long; the coordinator's own floor still decides. */
const REQUEST_SPACING_MS = 60 * 1000;
const lastAskedAt = new Map<string, number>();

/**
 * Asks the coordinator, without waiting and without forcing, to read a provider's accounts: the same load every other
 * reader makes, so the provider's floor, backoff and one-at-a-time rule hold. What it says of a full account, or of one
 * with room again, is written as the usage page's own read writes it, so the next turn goes by it. Never throws.
 */
export function requestUsageRead(provider: string, cfg?: PlayerOneConfig, now = Date.now()): void {
  const usageId = resolveUsageProviderId(provider);
  if (!usageId || PROVIDER_USAGE_POLICIES[usageId]?.onDemandOnly) {
    return;
  }
  if (now - (lastAskedAt.get(usageId) ?? Number.NEGATIVE_INFINITY) < REQUEST_SPACING_MS) {
    return;
  }
  lastAskedAt.set(usageId, now);
  setImmediate(() => {
    loadProviderUsageSummary({ providers: [usageId], ...(cfg ? { config: cfg } : {}) })
      .then((summary) => reconcileProviderUsageCooldowns(summary))
      .catch((error: unknown) => {
        log.warn(
          `evt=placement_usage_read_failed provider=${usageId} error=${error instanceof Error ? error.name : typeof error}`,
        );
      });
  });
}
