/**
 * Mode 2 (`machine-signed-in`, e.g. Antigravity) per-machine sign-in/quota
 * health and per-session quota
 * freshness tracking (D-1203; plan 03-pools-and-harnesses.md §3).
 *
 * Distinguishes "machine is signed in" from "running session has fresh quota":
 * - When a machine's quota runs out, `recordMachineQuotaExhausted` returns
 *   `shouldNotifyAssigner: true` ONCE per outage window (never spamming).
 * - When the machine renews sign-in or quota (`recordMachineQuotaRenewed`),
 *   pre-outage sessions on that machine are marked stale so `harnesses.pool.get`
 *   counts them in `staleSessions` and callers can replace them cleanly.
 */

import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { isProfileInCooldown, resolveProfileUnusableUntil } from "../../agents/auth-profiles/usage.js";
import { ownSignInProviderOf } from "../../canon/harnesses/index.js";
import {
  GOOGLE_ANTIGRAVITY_PROVIDER,
  MACHINE_SIGN_IN_METADATA,
  type MachineSignInTarget,
  machineSignInProfileId,
  machineSignInTargetKey,
  machineSignInTargetOfProfile,
} from "../../canon/machine-sign-in.js";
import type { SessionAcpMeta, SessionEntry } from "../../config/sessions/types.js";
import { isPairedComputer } from "../../machines/paired.js";
import { resolveShownDeviceName } from "../../shared/device-name.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
import {
  DEFAULT_MACHINE_QUOTA_HOLD_PERCENT,
  MACHINE_QUOTA_HOLD_MAX_AGE_MS,
  type MachineQuotaSnapshot,
  buildMachineQuotaSnapshot,
} from "./machine-quota-store.js";

export type MachineSignedInQuotaState = "ready" | "low" | "exhausted" | "expired" | "needs-verifying" | "unknown";

export type HarnessMachineSummary = {
  nodeId: string;
  /** The sign-in's own home on the computer; absent for the account's own home. */
  home?: string;
  /** The computer as the machines list names it; its device name only for a computer outside the list. Never the home. */
  name: string;
  /** The computer's device name as Sidekick reports it, with the home when the sign-in is in one of its own. */
  displayName: string;
  online: boolean;
  signedIn: boolean;
  quotaState: MachineSignedInQuotaState;
  /** Per-group remaining quota and reset times read on the machine (`agy usage --json`, 1.5.30+). */
  quota?: MachineQuotaSnapshot;
  /** Sessions on this sign-in with a turn running in this gateway now (the page's "Working"). */
  activeSessions: number;
  /** Sessions not stopped, started before the sign-in's last renewal after an outage, which hold its old quota state. */
  staleSessions: number;
};

type MachineFreshnessState = {
  /** Outage window timestamp (`until`) already reported to the assigner. */
  reportedOutageUntil?: number;
  /** Epoch ms when the last quota outage occurred on this machine. */
  lastOutageAt?: number;
  /** Epoch ms when the machine last renewed sign-in or quota after an outage. */
  renewedAt?: number;
};

type MachineLimitHitState = {
  /** UTC day (`YYYY-MM-DD`) for `count`. */
  day: string;
  count: number;
  lastHitAt: number;
};

type MachineQuotaExhaustedListener = (event: {
  provider: string;
  nodeId: string;
  home?: string;
  until: number;
}) => void;

const machineFreshness = new Map<string, MachineFreshnessState>();
const machineLimitHits = new Map<string, MachineLimitHitState>();
/** When each sign-in was last signed in again, or seen as another account (epoch ms). */
const signInChangedAt = new Map<string, number>();
const quotaExhaustedListeners = new Set<MachineQuotaExhaustedListener>();

/** Subscribe to new machine quota exhaustion events (fires at most once per outage window). */
export function registerMachineQuotaExhaustedListener(listener: MachineQuotaExhaustedListener): () => void {
  quotaExhaustedListeners.add(listener);
  return () => {
    quotaExhaustedListeners.delete(listener);
  };
}

/** Per sign-in (computer and home); the account's own home keeps the per-computer key it had. */
function machineKey(provider: string, nodeId: string, home?: string): string {
  return `${provider.trim().toLowerCase()}:${machineSignInTargetKey({ nodeId, ...(home ? { home } : {}) })}`;
}

function limitHitKey(provider: string, nodeId: string, storeId?: string, home?: string): string {
  const base = machineKey(provider, nodeId, home);
  const store = storeId?.trim().toLowerCase();
  return store ? `${base}:${store}` : base;
}

function utcDayOf(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function bumpLimitHit(key: string, now: number): void {
  const day = utcDayOf(now);
  const current = machineLimitHits.get(key);
  if (current && current.day === day) {
    machineLimitHits.set(key, { day, count: current.count + 1, lastHitAt: now });
  } else {
    machineLimitHits.set(key, { day, count: 1, lastHitAt: now });
  }
}

/**
 * Record a machine quota exhaustion event. Returns `shouldNotifyAssigner: true`
 * at most once per outage window (`until`) so the assigner is notified once.
 */
export function recordMachineQuotaExhausted(params: {
  provider?: string;
  nodeId: string;
  /** The sign-in's own home on the computer; none for the account's own home. */
  home?: string;
  storeId?: string;
  until: number;
  now?: number;
}): { shouldNotifyAssigner: boolean } {
  const provider = params.provider ?? GOOGLE_ANTIGRAVITY_PROVIDER;
  const key = machineKey(provider, params.nodeId, params.home);
  const now = params.now ?? Date.now();
  const current = machineFreshness.get(key) ?? {};
  const alreadyReported =
    current.reportedOutageUntil !== undefined && Math.abs(current.reportedOutageUntil - params.until) < 60_000;
  machineFreshness.set(key, {
    ...current,
    reportedOutageUntil: params.until,
    lastOutageAt: now,
  });
  if (!alreadyReported) {
    bumpLimitHit(limitHitKey(provider, params.nodeId, undefined, params.home), now);
    if (params.storeId?.trim()) {
      bumpLimitHit(limitHitKey(provider, params.nodeId, params.storeId, params.home), now);
    }
    for (const listener of quotaExhaustedListeners) {
      try {
        listener({
          provider,
          nodeId: params.nodeId,
          ...(params.home ? { home: params.home } : {}),
          until: params.until,
        });
      } catch {
        // Never disrupt turn failure handling if a quota refresh listener throws.
      }
    }
  }
  return { shouldNotifyAssigner: !alreadyReported };
}

/**
 * Read today's (UTC) quota outage-window count and last outage timestamp for a machine sign-in store.
 * Counts once per distinct outage window (matching `shouldNotifyAssigner`, so multiple coders hitting
 * the same outage do not multiply the count). Held in memory only — resets when the gateway restarts.
 * Falls back to the node-wide counter when no store-specific hit has been recorded (except for
 * shared desktop stores, which coders do not run on).
 */
export function getMachineLimitHits(
  provider: string,
  nodeId: string,
  storeId?: string,
  now: number = Date.now(),
  home?: string,
): { limitHitsToday: number; lastLimitHitAt?: number } {
  const day = utcDayOf(now);
  const normalizedStore = storeId?.trim().toLowerCase();
  const storeEntry = normalizedStore
    ? machineLimitHits.get(limitHitKey(provider, nodeId, normalizedStore, home))
    : undefined;
  const fallbackEntry =
    normalizedStore === "desktop" ? undefined : machineLimitHits.get(limitHitKey(provider, nodeId, undefined, home));
  const entry = storeEntry ?? fallbackEntry;
  if (!entry) {
    return { limitHitsToday: 0 };
  }
  return {
    limitHitsToday: entry.day === day ? entry.count : 0,
    lastLimitHitAt: entry.lastHitAt,
  };
}

/**
 * Record that a machine renewed sign-in or quota (e.g. fresh turn succeeded or
 * operator re-signed in after an outage/expiry). Marks any pre-outage sessions
 * started before `now` as stale so they can be replaced cleanly.
 */
export function recordMachineQuotaRenewed(params: { provider?: string; nodeId: string; home?: string; now?: number }): {
  renewedAt: number;
} {
  const provider = params.provider ?? GOOGLE_ANTIGRAVITY_PROVIDER;
  const key = machineKey(provider, params.nodeId, params.home);
  const now = params.now ?? Date.now();
  const current = machineFreshness.get(key);
  const hadOutage = Boolean(current?.lastOutageAt || current?.reportedOutageUntil);
  const renewedAt = hadOutage ? now : current?.renewedAt;
  machineFreshness.set(key, renewedAt !== undefined ? { renewedAt } : {});
  return { renewedAt: renewedAt ?? now };
}

/**
 * True when a session on `nodeId` was created before the machine's most recent
 * post-outage quota/sign-in renewal, meaning its process holds stale pre-outage
 * quota state and should be replaced rather than reused as idle.
 */
export function isSessionStaleOnMachine(params: {
  provider?: string;
  nodeId: string;
  home?: string;
  sessionCreatedAt: number;
}): boolean {
  const provider = params.provider ?? GOOGLE_ANTIGRAVITY_PROVIDER;
  const state = machineFreshness.get(machineKey(provider, params.nodeId, params.home));
  if (!state?.renewedAt) {
    return false;
  }
  return params.sessionCreatedAt < state.renewedAt;
}

/**
 * Record that a sign-in changed on its computer: signed in again there, or seen as another account. A harness process
 * started before that still holds the old one, so its session starts it again at its next turn (`live-session.ts`).
 * In memory only: a gateway restart ends those processes, and what a chat is checked against is on the account
 * (`signInUnreadSince`, `accountMovedAt`).
 */
export function recordMachineSignInChanged(params: {
  provider: string;
  nodeId: string;
  home?: string;
  now: number;
}): void {
  signInChangedAt.set(machineKey(params.provider, params.nodeId, params.home), params.now);
}

/** When that sign-in last changed on its computer; none when it has not since this gateway started. */
export function machineSignInChangedAt(signIn: {
  provider: string;
  nodeId: string;
  home?: string;
}): number | undefined {
  return signInChangedAt.get(machineKey(signIn.provider, signIn.nodeId, signIn.home));
}

/** The same for the sign-in a harness runs on there. */
export function harnessSignInChangedAt(params: { harness: string; nodeId: string; home?: string }): number | undefined {
  const provider = ownSignInProviderOf(params.harness);
  return provider ? machineSignInChangedAt({ ...params, provider }) : undefined;
}

/** Reset in-memory machine freshness tracking (unit tests only). */
export function resetMachineFreshnessForTests(): void {
  machineFreshness.clear();
  machineLimitHits.clear();
  signInChangedAt.clear();
}

/** Resolve a machine's current quota / sign-in state from the auth profile store. */
export function resolveMachineQuotaState(params: {
  store: AuthProfileStore | undefined;
  nodeId: string;
  home?: string;
  provider: string;
  now: number;
}): { signedIn: boolean; quotaState: MachineSignedInQuotaState } {
  const { store, nodeId, provider, now } = params;
  if (!store) {
    return { signedIn: false, quotaState: "unknown" };
  }
  const profileId = machineSignInProfileId(nodeId, provider, params.home);
  const stored = store.profiles[profileId];
  const account = stored?.type === "machine" ? stored : undefined;
  if (!account) {
    return { signedIn: false, quotaState: "unknown" };
  }
  if (account.status === "expired") {
    return { signedIn: false, quotaState: "expired" };
  }
  if (account.status === "needs-verifying") {
    return { signedIn: false, quotaState: "needs-verifying" };
  }
  const stats = store.usageStats?.[profileId];
  const restingUntil = stats && isProfileInCooldown(store, profileId, now) ? resolveProfileUnusableUntil(stats) : null;
  if (restingUntil && restingUntil > now) {
    return { signedIn: true, quotaState: "exhausted" };
  }
  return { signedIn: true, quotaState: "ready" };
}

function sessionNodeId(entry: SessionEntry, acp: SessionAcpMeta): string | undefined {
  const metaRecord = acp as unknown as Record<string, unknown>;
  const fromAcp =
    typeof metaRecord.nodeId === "string"
      ? metaRecord.nodeId.trim()
      : typeof metaRecord.machineNodeId === "string"
        ? metaRecord.machineNodeId.trim()
        : undefined;
  if (fromAcp) {
    return fromAcp;
  }
  const entryRecord = entry as unknown as Record<string, unknown>;
  return typeof entryRecord.execNode === "string" && entryRecord.execNode.trim()
    ? entryRecord.execNode.trim()
    : undefined;
}

function sessionCreatedTimestamp(entry: SessionEntry, acp: SessionAcpMeta): number {
  const acpRecord = acp as unknown as Record<string, unknown>;
  if (typeof acpRecord.createdAt === "number" && Number.isFinite(acpRecord.createdAt)) {
    return acpRecord.createdAt;
  }
  const entryRecord = entry as unknown as Record<string, unknown>;
  if (typeof entryRecord.createdAt === "number" && Number.isFinite(entryRecord.createdAt)) {
    return entryRecord.createdAt;
  }
  return acp.lastActivityAt;
}

/** A sign-in's target as given, the account's own home for a bare node id. */
function targetOf(value: string | MachineSignInTarget): MachineSignInTarget {
  return typeof value === "string" ? { nodeId: value } : value;
}

/**
 * The sign-in a session runs on: the computer its row names, else its agent's (`resolver`). The home is always the
 * agent's, so it comes from the resolver even when the session names its node itself.
 */
export function sessionMachineTarget(params: {
  sessionKey: string;
  entry: SessionEntry;
  acp: SessionAcpMeta;
  resolver?: (sessionKey: string) => string | MachineSignInTarget | undefined;
}): MachineSignInTarget | undefined {
  const fromSession = sessionNodeId(params.entry, params.acp);
  const resolved = params.resolver?.(params.sessionKey);
  const resolvedTarget = resolved ? targetOf(resolved) : undefined;
  if (!fromSession) {
    return resolvedTarget;
  }
  return {
    nodeId: fromSession,
    ...(resolvedTarget?.home && resolvedTarget.nodeId === fromSession ? { home: resolvedTarget.home } : {}),
  };
}

/** The computer as a row names it: with its home, when the sign-in is in one of its own. */
function shownName(computerName: string, home: string | undefined): string {
  return home ? `${computerName} (~/${home})` : computerName;
}

/**
 * Build the Mode 2 (`machine-signed-in`) `machines` list for `harnesses.pool.get`: one row per sign-in, that is per
 * paired computer (its account's own home) and per home of its own there that an agent uses or an account was kept for.
 */
export function buildHarnessMachinesSummary(params: {
  harness: string;
  store: AuthProfileStore | undefined;
  nodes: readonly NodeListNode[];
  sessions: ReadonlyArray<{ sessionKey: string; entry: SessionEntry; acp: SessionAcpMeta }>;
  /**
   * A turn is running for this session in this gateway now. Only these count as active: a stored row whose last state
   * says `running` with no live turn is one a restart cut off, and an idle row is one nothing is running.
   */
  hasLiveTurn: (sessionKey: string) => boolean;
  now: number;
  /** Hold threshold (%) for evaluating `quota.startHold` and `"low"` badge state. */
  quotaHoldPercent?: number;
  /**
   * Optional fallback mapping an ACP session key to its agent's paired computer: its `nodeId`, or the node and the
   * sign-in home its agent's row names.
   */
  sessionNodeIdResolver?: (sessionKey: string) => string | MachineSignInTarget | undefined;
  /** The homes of their own that agents on this harness use, by computer (`agent_harness.sign_in_home`). */
  homesInUse?: readonly MachineSignInTarget[];
  /** The machines list's name for a paired computer, by its `nodeId`; undefined when the list has none. */
  machineNameOf?: (nodeId: string) => string | undefined;
}): HarnessMachineSummary[] {
  const provider = ownSignInProviderOf(params.harness) ?? GOOGLE_ANTIGRAVITY_PROVIDER;
  const byTarget = new Map<string, { target: MachineSignInTarget; displayName: string; online: boolean }>();
  const computers = new Map<string, { displayName: string; online: boolean }>();

  for (const node of params.nodes) {
    if (!isPairedComputer(node)) {
      continue;
    }
    const computer = {
      displayName: resolveShownDeviceName(node)?.trim() || node.nodeId,
      online: node.connected === true,
    };
    computers.set(node.nodeId, computer);
    byTarget.set(machineSignInTargetKey({ nodeId: node.nodeId }), { target: { nodeId: node.nodeId }, ...computer });
  }

  // Include sign-ins that hold a stored `MachineSignInCredential` even if currently offline/unlisted.
  if (params.store?.profiles) {
    for (const [profileId, cred] of Object.entries(params.store.profiles)) {
      if (cred.type !== "machine" || cred.provider !== provider) {
        continue;
      }
      const target = machineSignInTargetOfProfile(profileId) ?? { nodeId: cred.nodeId };
      const key = machineSignInTargetKey(target);
      if (!target.nodeId || byTarget.has(key)) {
        continue;
      }
      const computer = computers.get(target.nodeId);
      const computerName =
        computer?.displayName ?? (cred.metadata?.[MACHINE_SIGN_IN_METADATA.computerName]?.trim() || target.nodeId);
      byTarget.set(key, { target, displayName: computerName, online: computer?.online ?? false });
    }
  }

  // A home an agent uses has its row before its first sign-in is recorded, on a computer that is paired.
  for (const target of params.homesInUse ?? []) {
    const computer = computers.get(target.nodeId);
    const key = machineSignInTargetKey(target);
    if (computer && target.home && !byTarget.has(key)) {
      byTarget.set(key, { target: { nodeId: target.nodeId, home: target.home }, ...computer });
    }
  }

  const sessionCounts = new Map<string, { active: number; stale: number }>();
  for (const { sessionKey, entry, acp } of params.sessions) {
    const target = sessionMachineTarget({ sessionKey, entry, acp, resolver: params.sessionNodeIdResolver });
    if (!target) {
      continue;
    }
    const key = machineSignInTargetKey(target);
    const counts = sessionCounts.get(key) ?? { active: 0, stale: 0 };
    if (params.hasLiveTurn(sessionKey)) {
      counts.active += 1;
      sessionCounts.set(key, counts);
      continue;
    }
    // A stopped session never acts again, so it holds no quota state worth replacing.
    if (typeof entry.haltedAt === "number") {
      continue;
    }
    const stale = isSessionStaleOnMachine({
      provider,
      nodeId: target.nodeId,
      ...(target.home ? { home: target.home } : {}),
      sessionCreatedAt: sessionCreatedTimestamp(entry, acp),
    });
    if (stale) {
      counts.stale += 1;
      sessionCounts.set(key, counts);
    }
  }

  const thresholdPercent = params.quotaHoldPercent ?? DEFAULT_MACHINE_QUOTA_HOLD_PERCENT;
  return [...byTarget.entries()]
    .map(([key, info]): HarnessMachineSummary => {
      const { nodeId, home } = info.target;
      const { signedIn, quotaState: baseQuotaState } = resolveMachineQuotaState({
        store: params.store,
        nodeId,
        ...(home ? { home } : {}),
        provider,
        now: params.now,
      });
      const quota = buildMachineQuotaSnapshot({
        harness: params.harness,
        nodeId,
        ...(home ? { home } : {}),
        online: info.online,
        thresholdPercent,
        now: params.now,
      });
      let quotaState: MachineSignedInQuotaState = baseQuotaState;
      const readingYoungEnoughForState =
        quota.readAt !== undefined && params.now - quota.readAt <= MACHINE_QUOTA_HOLD_MAX_AGE_MS;
      if (
        baseQuotaState !== "exhausted" &&
        baseQuotaState !== "expired" &&
        baseQuotaState !== "needs-verifying" &&
        quota.status === "ok" &&
        quota.groups.length > 0 &&
        readingYoungEnoughForState
      ) {
        const minRemaining = Math.min(...quota.groups.map((g) => g.minRemainingPercent));
        if (minRemaining <= 0) {
          quotaState = "exhausted";
        } else if (quota.groups.some((g) => g.holdingStarts) || minRemaining <= Math.max(thresholdPercent, 15)) {
          quotaState = "low";
        } else {
          quotaState = "ready";
        }
      }
      const counts = sessionCounts.get(key) ?? { active: 0, stale: 0 };
      return {
        nodeId,
        ...(home ? { home } : {}),
        name: params.machineNameOf?.(nodeId)?.trim() || info.displayName,
        displayName: shownName(info.displayName, home),
        online: info.online,
        signedIn,
        quotaState,
        quota,
        activeSessions: counts.active,
        staleSessions: counts.stale,
      };
    })
    .toSorted((a, b) => Number(b.online) - Number(a.online) || a.displayName.localeCompare(b.displayName));
}
