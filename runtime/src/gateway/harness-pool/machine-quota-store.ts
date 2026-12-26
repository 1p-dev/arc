/**
 * In-memory cache and pure evaluation for machine-held harness CLI quota reads
 * (e.g. Antigravity `agy usage --json`, 1.5.30+, T-1214).
 *
 * Leaf-only (no Sidekick, gateway, or plugin imports) so `agents/harnesses/sign-in.ts`,
 * `gateway/harness-pool/machine-sessions.ts`, and `acp/control-plane/harness-endpoint.runtime.ts`
 * can read cached quota and evaluate start holds without circular dependencies or heavy chunks.
 */

import { type MachineSignInTarget, machineSignInTargetKey } from "../../canon/machine-sign-in.js";
import type {
  ProviderHarnessQuotaBucket,
  ProviderHarnessQuotaGroup,
  ProviderHarnessQuotaReading,
} from "../../plugins/types.js";

export {
  DEFAULT_MACHINE_QUOTA_HOLD_PERCENT,
  MAX_MACHINE_QUOTA_HOLD_PERCENT,
  normalizeQuotaHoldPercent,
} from "../../canon/harnesses/quota-hold.js";
/** Background poll cadence for eligible online paired computers (never per turn). */
export const MACHINE_QUOTA_POLL_INTERVAL_MS = 5 * 60_000;
/** Lead subtracted from poll interval for `nextRefreshAt` so each 5-min timer tick runs instead of skipping. */
export const MACHINE_QUOTA_POLL_LEAD_MS = 30_000;
/** How long a successful reading is considered fresh for display (poll interval + 1 min grace). */
export const MACHINE_QUOTA_FRESH_MS = 6 * 60_000;
/** Maximum age of a reading allowed to hold new starts (stale readings fail open). */
export const MACHINE_QUOTA_HOLD_MAX_AGE_MS = 15 * 60_000;
/** Maximum age of a last-good reading kept for display after a transient failure or disconnect. */
export const MACHINE_QUOTA_STALE_DISPLAY_MS = 30 * 60_000;
/** Minimum gap between on-demand live reads on the same computer. */
export const MACHINE_QUOTA_ON_DEMAND_FLOOR_MS = 60_000;
/** Backoff when `agy` is missing or older than 1.5.30 (cleared if Sidekick reconnects). */
export const MACHINE_QUOTA_UNSUPPORTED_BACKOFF_MS = 15 * 60_000;
/** Backoff after a transient command failure or timeout. */
export const MACHINE_QUOTA_ERROR_BACKOFF_MS = 5 * 60_000;

export type MachineQuotaNotReportedReason =
  | "unsupported_version"
  | "not_installed"
  | "offline"
  | "command_failed"
  | "not_read_yet";

export type MachineQuotaBucket = ProviderHarnessQuotaBucket;

export type MachineQuotaGroup = ProviderHarnessQuotaGroup & {
  /** Lowest remaining percentage across active (non-past-reset) buckets in this group. */
  minRemainingPercent: number;
  /** True when this group would hold new starts under the active threshold and reading age. */
  holdingStarts: boolean;
  /** Plain-word explanation when `holdingStarts` is true. */
  holdReason?: string;
};

export type MachineQuotaSnapshot = {
  status: "ok" | "not_reported";
  reason?: MachineQuotaNotReportedReason;
  observedAt?: number;
  readAt?: number;
  stale?: boolean;
  nextRefreshAt?: number;
  groups: MachineQuotaGroup[];
  startHold?: {
    thresholdPercent: number;
    heldGroups: string[];
  };
};

export type MachineQuotaCacheEntry = {
  status: "ok" | "not_reported";
  reason?: MachineQuotaNotReportedReason;
  observedAt: number;
  readAt?: number;
  nextRefreshAt: number;
  /** Sidekick connection id when this entry was recorded, so a reconnect clears unsupported backoff. */
  connectionId?: string;
  groups: ProviderHarnessQuotaGroup[];
};

export type MachineQuotaStartHoldResult =
  | { held: false }
  | {
      held: true;
      groupName: string;
      window: string;
      windowLabel: string;
      remainingPercent: number;
      thresholdPercent: number;
      resetAt?: number;
      readAt: number;
      message: string;
      /** For the operator's own turn: the name can be an email. */
      namedMessage?: string;
    };

/** Default store id for a paired computer OS (`"file"` on Windows, `"default"` on POSIX/WSL). */
export function defaultMachineQuotaStoreId(os?: string): string {
  const norm = os?.trim().toLowerCase() ?? "";
  return norm === "windows" || norm === "win32" ? "file" : "default";
}

export function normalizeMachineQuotaStoreId(storeId: string | undefined, os?: string): string {
  const trimmed = storeId?.trim().toLowerCase();
  return trimmed || defaultMachineQuotaStoreId(os);
}

const cache = new Map<string, MachineQuotaCacheEntry>();

/**
 * Each home on a machine has at most one readable CLI store (`"file"` on Windows, `"default"` on POSIX/WSL;
 * `"desktop"` is forbidden), so cache, floor, and single-flight keys are strictly per `(harness, nodeId, home)`
 * (the account's own home keeps the `(harness, nodeId)` key it had before homes).
 */
function cacheKey(harness: string, target: MachineSignInTarget): string {
  return `${harness.trim().toLowerCase()}:${machineSignInTargetKey(target)}`;
}

/** A bare node id is the account's own home on it. */
function targetOf(target: string | MachineSignInTarget): MachineSignInTarget {
  return typeof target === "string" ? { nodeId: target } : target;
}

export function getCachedMachineQuotaEntry(
  harness: string,
  target: string | MachineSignInTarget,
): MachineQuotaCacheEntry | undefined {
  return cache.get(cacheKey(harness, targetOf(target)));
}

export function setCachedMachineQuotaEntry(
  harness: string,
  target: string | MachineSignInTarget,
  entry: MachineQuotaCacheEntry,
): void {
  cache.set(cacheKey(harness, targetOf(target)), entry);
}

/** Forgets every reading on the computer `nodeId`, in every home there. */
export function clearCachedMachineQuotaForNode(nodeId: string): void {
  const own = `:${nodeId.trim()}`;
  const inHome = `${own}~`;
  for (const key of cache.keys()) {
    if (key.endsWith(own) || key.includes(inHome)) {
      cache.delete(key);
    }
  }
}

export function resetMachineQuotaCacheForTests(): void {
  cache.clear();
}

function isBucketActive(bucket: ProviderHarnessQuotaBucket, now: number): boolean {
  return bucket.resetAt === undefined || bucket.resetAt > now;
}

function formatWindowWords(window: string): string {
  const lower = window.trim().toLowerCase();
  if (lower === "5h") {
    return "5-hour";
  }
  if (lower === "weekly") {
    return "weekly";
  }
  return window.trim() || "limit";
}

function formatShortGroupName(name: string): string {
  return name.replace(/\s+models$/iu, "").trim() || name;
}

function activeBucketsOf(group: ProviderHarnessQuotaGroup, now: number): ProviderHarnessQuotaBucket[] {
  return group.buckets.filter((bucket) => isBucketActive(bucket, now));
}

function lowestActiveBucket(group: ProviderHarnessQuotaGroup, now: number): ProviderHarnessQuotaBucket | undefined {
  const active = activeBucketsOf(group, now);
  if (active.length === 0) {
    return undefined;
  }
  return active.reduce((lowest, bucket) => (bucket.remainingPercent < lowest.remainingPercent ? bucket : lowest));
}

/**
 * Returns the cached quota reading for `usage.status` (`ProviderHarnessSignInRuntimeContext.readMachineQuota`).
 * Drops readings older than `MACHINE_QUOTA_STALE_DISPLAY_MS` so very old numbers never mislead.
 */
export function readMachineQuotaReading(
  harness: string,
  target: string | MachineSignInTarget,
  now: number,
): ProviderHarnessQuotaReading | undefined {
  const entry = getCachedMachineQuotaEntry(harness, target);
  if (!entry) {
    return undefined;
  }
  if (entry.status === "ok" && entry.readAt !== undefined && entry.groups.length > 0) {
    const age = now - entry.readAt;
    if (age <= MACHINE_QUOTA_STALE_DISPLAY_MS) {
      return {
        status: "ok",
        observedAt: entry.observedAt,
        readAt: entry.readAt,
        stale: age > MACHINE_QUOTA_FRESH_MS,
        nextRefreshAt: entry.nextRefreshAt,
        groups: entry.groups,
      };
    }
  }
  return {
    status: "not_reported",
    ...(entry.reason ? { reason: entry.reason } : {}),
    observedAt: entry.observedAt,
    nextRefreshAt: entry.nextRefreshAt,
    groups: [],
  };
}

/**
 * Builds the `MachineQuotaSnapshot` returned by `harnesses.pool.get`, `harnesses.quota.get`,
 * and `harnesses.quota.refresh`.
 */
export function buildMachineQuotaSnapshot(params: {
  harness: string;
  nodeId: string;
  /** The sign-in's own home on the computer; none for the account's own home. */
  home?: string;
  online: boolean;
  thresholdPercent: number;
  now: number;
}): MachineQuotaSnapshot {
  const { harness, nodeId, home, online, thresholdPercent, now } = params;
  const entry = getCachedMachineQuotaEntry(harness, { nodeId, ...(home ? { home } : {}) });
  if (!entry) {
    return {
      status: "not_reported",
      reason: online ? "not_read_yet" : "offline",
      groups: [],
    };
  }
  const hasDisplayableReading =
    entry.status === "ok" &&
    entry.readAt !== undefined &&
    entry.groups.length > 0 &&
    now - entry.readAt <= MACHINE_QUOTA_STALE_DISPLAY_MS;

  if (!hasDisplayableReading) {
    // The stored reason is from the last attempt: a computer that has reconnected since is not offline.
    const storedReason = online && entry.reason === "offline" ? "not_read_yet" : entry.reason;
    return {
      status: "not_reported",
      reason: storedReason ?? (online ? "command_failed" : "offline"),
      observedAt: entry.observedAt,
      nextRefreshAt: entry.nextRefreshAt,
      groups: [],
    };
  }

  const readAt = entry.readAt!;
  const age = now - readAt;
  const stale = !online || age > MACHINE_QUOTA_FRESH_MS;
  const holdEligible = thresholdPercent > 0 && age <= MACHINE_QUOTA_HOLD_MAX_AGE_MS;
  const heldGroups: string[] = [];

  const groups: MachineQuotaGroup[] = entry.groups.map((group) => {
    const lowest = lowestActiveBucket(group, now);
    const minRemainingPercent = lowest ? lowest.remainingPercent : 100;
    const holdingStarts = Boolean(holdEligible && lowest && lowest.remainingPercent <= thresholdPercent);
    let holdReason: string | undefined;
    if (holdingStarts && lowest) {
      heldGroups.push(group.name);
      const winLabel = formatWindowWords(lowest.window);
      const resetPart = lowest.resetAt !== undefined ? `, resets at ${new Date(lowest.resetAt).toISOString()}` : "";
      holdReason = `${formatShortGroupName(group.name)} ${winLabel} quota is at ${lowest.remainingPercent}%${resetPart}`;
    }
    return {
      ...group,
      minRemainingPercent,
      holdingStarts,
      ...(holdReason ? { holdReason } : {}),
    };
  });

  return {
    status: "ok",
    observedAt: entry.observedAt,
    readAt,
    ...(stale ? { stale: true } : {}),
    nextRefreshAt: entry.nextRefreshAt,
    groups,
    ...(heldGroups.length > 0
      ? {
          startHold: {
            thresholdPercent,
            heldGroups,
          },
        }
      : {}),
  };
}

/**
 * Decides whether a NEW harness start on `nodeId` should be held because the model group's active quota
 * is at or below `thresholdPercent`. Always fails open when disabled (`thresholdPercent <= 0`),
 * when quota is `"not_reported"`, when the reading is stale (`> 15 min`), or when the bucket's reset has passed.
 */
export function evaluateMachineQuotaStartHold(params: {
  harness: string;
  displayName: string;
  nodeId: string;
  /** The sign-in's own home on the computer; none for the account's own home. */
  home?: string;
  computerName: string;
  /** The sign-in by its name and computer, where that computer holds several: `namedMessage` uses it. */
  namedSignIn?: string;
  pinnedModel?: string;
  thresholdPercent: number;
  now: number;
  selectGroup?: (
    model: string | undefined,
    groups: readonly ProviderHarnessQuotaGroup[],
  ) => ProviderHarnessQuotaGroup | undefined;
  /**
   * The other sign-ins of the same account (the same email a probe saw, `sameAccountSignIns`): one account's quota is
   * one quota, so the freshest good read of any of them decides, and a second home never makes more.
   */
  sharedWith?: readonly MachineSignInTarget[];
}): MachineQuotaStartHoldResult {
  const { harness, displayName, nodeId, home, computerName, pinnedModel, thresholdPercent, now, selectGroup } = params;
  if (thresholdPercent <= 0) {
    return { held: false };
  }
  let entry: MachineQuotaCacheEntry | undefined;
  for (const target of [{ nodeId, ...(home ? { home } : {}) }, ...(params.sharedWith ?? [])]) {
    const read = getCachedMachineQuotaEntry(harness, target);
    if (read?.status !== "ok" || read.readAt === undefined || read.groups.length === 0) {
      continue;
    }
    if (!entry || (entry.readAt ?? 0) < read.readAt) {
      entry = read;
    }
  }
  if (!entry || entry.status !== "ok" || entry.readAt === undefined || entry.groups.length === 0) {
    return { held: false };
  }
  if (now - entry.readAt > MACHINE_QUOTA_HOLD_MAX_AGE_MS) {
    return { held: false };
  }
  const group = selectGroup ? selectGroup(pinnedModel, entry.groups) : entry.groups[0];
  if (!group) {
    return { held: false };
  }
  const lowest = lowestActiveBucket(group, now);
  if (!lowest || lowest.remainingPercent > thresholdPercent) {
    return { held: false };
  }
  const windowLabel = formatWindowWords(lowest.window);
  const shortGroup = formatShortGroupName(group.name);
  const until = lowest.resetAt !== undefined ? new Date(lowest.resetAt).toISOString() : "it resets";
  const say = (whose: string) =>
    `${displayName} was not started: the ${shortGroup} ${windowLabel} quota ${whose} has ${lowest.remainingPercent}% left. ` +
    `New chats on ${shortGroup} models can't start until ${until}. ` +
    `To start sooner, lower Quota hold in Admin > Harnesses.`;
  return {
    held: true,
    groupName: group.name,
    window: lowest.window,
    windowLabel,
    remainingPercent: lowest.remainingPercent,
    thresholdPercent,
    ...(lowest.resetAt !== undefined ? { resetAt: lowest.resetAt } : {}),
    readAt: entry.readAt,
    message: say(`on ${computerName}`),
    ...(params.namedSignIn ? { namedMessage: say(`of ${params.namedSignIn}`) } : {}),
  };
}
