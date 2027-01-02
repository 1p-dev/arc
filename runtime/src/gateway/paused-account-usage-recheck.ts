/**
 * Periodic usage check for accounts resting in a long usage-limit pause.
 *
 * - Runs on the gateway maintenance scheduler every 5 minutes, skipping config
 *   loads and network work when no account holds a long usage-limit pause.
 * - Checks only usage-limit pauses (`paused-account-usage-selection.ts`), using
 *   only already-valid stored tokens (`noRefresh: true`, never refreshing OAuth),
 *   skipping separate limit-reset reads (`skipLimitResets: true`), and never
 *   bypassing `ProviderUsageOrchestrator` floors, backoffs, or `Retry-After`.
 */

import { loadAuthProfileStoreForRuntime } from "../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { reconcileProviderUsageCooldowns } from "../agents/cooldown/reconcile.js";
import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { formatErrorMessage } from "../infra/errors.js";
import { loadProviderUsageSummary } from "../infra/provider-usage.load.js";
import type { UsageProviderId, UsageSummary } from "../infra/provider-usage.types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { MaintenanceJob, MaintenanceRunContext } from "./maintenance-scheduler.js";
import {
  computePauseRecheckBackoffMs,
  finiteTimestamp,
  hasAnyLongUsagePause,
  holdsFingerprint,
  LONG_PAUSE_MIN_REMAINING_MS,
  PAUSE_RECHECK_BASE_BACKOFF_MS,
  PAUSE_RECHECK_MAX_BACKOFF_MS,
  PAUSE_RECHECK_MIN_INITIAL_DELAY_MS,
  selectLongPausedAccounts,
  type PausedUsageCandidate,
  type PauseRecheckState,
} from "./paused-account-usage-selection.js";

export {
  computePauseRecheckBackoffMs,
  LONG_PAUSE_MIN_REMAINING_MS,
  PAUSE_RECHECK_BASE_BACKOFF_MS,
  PAUSE_RECHECK_MAX_BACKOFF_MS,
  PAUSE_RECHECK_MIN_INITIAL_DELAY_MS,
  selectLongPausedAccounts,
  type PausedUsageCandidate,
  type PauseRecheckState,
};

const MINUTE_MS = 60_000;

const log = createSubsystemLogger("gateway/paused-account-usage-recheck");

export const PAUSED_ACCOUNT_USAGE_RECHECK_JOB = "paused-account-usage-recheck";
export const PAUSED_ACCOUNT_USAGE_RECHECK_INTERVAL_MS = 5 * MINUTE_MS;
/** Covers sequential usage reads for up to 8 paused accounts without tripping the 30 s default ceiling. */
export const PAUSED_ACCOUNT_USAGE_RECHECK_CEILING_MS = 90_000;
/** Hard cap on paused accounts checked per scheduler tick so large installs stay bounded. */
export const PAUSE_RECHECK_MAX_ACCOUNTS_PER_RUN = 8;
export const PAUSE_RECHECK_TIMEOUT_MS = 8_000;

export const PAUSED_ACCOUNT_USAGE_RECHECK_EVENTS = {
  lifted: "paused-account-usage-lifted",
  failed: "paused-account-usage-recheck-failed",
} as const;

const STORE_READ_OPTIONS = {
  readOnly: true,
  allowKeychainPrompt: false,
  mode: "canonical-no-external-sync",
} as const;

export type PausedAccountUsageRecheckResult = {
  paused: number;
  checked: number;
  lifted: number;
  deferred: number;
  failedIds: string[];
};

export type PausedAccountUsageRecheckDeps = {
  now?: () => number;
  loadStore?: () => AuthProfileStore;
  config?: PlayerOneConfig;
  loadConfig?: () => PlayerOneConfig;
  loadUsage?: (params: {
    providers: UsageProviderId[];
    profileId: string;
    config: PlayerOneConfig;
    now: number;
    timeoutMs: number;
    awaitRefresh: true;
    noRefresh: true;
    skipLimitResets: true;
  }) => Promise<UsageSummary>;
  reconcile?: typeof reconcileProviderUsageCooldowns;
  state?: Map<string, PauseRecheckState>;
  maxAccountsPerRun?: number;
  timeoutMs?: number;
};

const defaultRecheckState = new Map<string, PauseRecheckState>();
let inFlightPass: Promise<PausedAccountUsageRecheckResult> | null = null;

function defaultLoadStore(): AuthProfileStore {
  return loadAuthProfileStoreForRuntime(undefined, STORE_READ_OPTIONS);
}

function emptyResult(): PausedAccountUsageRecheckResult {
  return { paused: 0, checked: 0, lifted: 0, deferred: 0, failedIds: [] };
}

async function executeRecheckPass(
  deps: PausedAccountUsageRecheckDeps,
  context?: MaintenanceRunContext,
): Promise<PausedAccountUsageRecheckResult> {
  const now = deps.now ? deps.now() : Date.now();
  if (!Number.isFinite(now)) {
    return emptyResult();
  }
  const recheckState = deps.state ?? defaultRecheckState;
  const store = (deps.loadStore ?? defaultLoadStore)();
  if (!hasAnyLongUsagePause(store, now)) {
    recheckState.clear();
    return emptyResult();
  }

  const config = deps.config ?? (deps.loadConfig ?? loadConfig)();
  const candidates = selectLongPausedAccounts({ store, now, config });
  const activeIds = new Set(candidates.map((candidate) => candidate.profileId));
  for (const profileId of recheckState.keys()) {
    if (!activeIds.has(profileId)) {
      recheckState.delete(profileId);
    }
  }
  if (candidates.length === 0) {
    return emptyResult();
  }

  const requested = context?.requested === true;
  const due: Array<{ candidate: PausedUsageCandidate; lastCheckedAt: number }> = [];
  for (const candidate of candidates) {
    const prev = recheckState.get(candidate.profileId);
    const isNewPause =
      prev !== undefined && candidate.pauseAnchorAt !== undefined && prev.anchorAt !== candidate.pauseAnchorAt;
    if (isNewPause) {
      recheckState.delete(candidate.profileId);
    }
    const state = isNewPause ? undefined : prev;
    const isDue =
      requested ||
      (state !== undefined
        ? now >= state.nextCheckAt
        : candidate.pauseAnchorAt === undefined || now >= candidate.pauseAnchorAt + candidate.initialDelayMs);
    if (isDue) {
      due.push({ candidate, lastCheckedAt: state?.lastCheckedAt ?? 0 });
    }
  }

  if (due.length === 0) {
    return { paused: candidates.length, checked: 0, lifted: 0, deferred: 0, failedIds: [] };
  }

  // Longest-unchecked first so no paused account starves under the per-run cap.
  const sortedDue = due.toSorted(
    (left, right) =>
      left.lastCheckedAt - right.lastCheckedAt ||
      left.candidate.until - right.candidate.until ||
      left.candidate.profileId.localeCompare(right.candidate.profileId),
  );

  const maxAccountsPerRun = Math.max(1, Math.floor(deps.maxAccountsPerRun ?? PAUSE_RECHECK_MAX_ACCOUNTS_PER_RUN));
  const batch = sortedDue.slice(0, maxAccountsPerRun);
  const deferred = Math.max(0, sortedDue.length - batch.length);
  const loadUsage = deps.loadUsage ?? loadProviderUsageSummary;
  const reconcile = deps.reconcile ?? reconcileProviderUsageCooldowns;
  const timeoutMs = deps.timeoutMs ?? PAUSE_RECHECK_TIMEOUT_MS;

  let checked = 0;
  let lifted = 0;
  const failedIds: string[] = [];

  for (const { candidate } of batch) {
    const prevState = recheckState.get(candidate.profileId);
    try {
      const summary = await loadUsage({
        providers: [candidate.usageProvider],
        profileId: candidate.profileId,
        config,
        now,
        timeoutMs,
        awaitRefresh: true,
        noRefresh: true,
        skipLimitResets: true,
      });
      const own = summary.providers.filter((entry) => entry.profileId === candidate.profileId);
      const snapshot = own[0];
      const cleared =
        own.length > 0
          ? await reconcile({ ...summary, providers: own }, now, {
              onlyIfStats: (id, existing) =>
                id === candidate.profileId && holdsFingerprint(existing, now) === candidate.holdsKey,
            })
          : [];
      checked += 1;

      if (cleared.includes(candidate.profileId)) {
        recheckState.delete(candidate.profileId);
        lifted += 1;
        const liftedEvt = PAUSED_ACCOUNT_USAGE_RECHECK_EVENTS.lifted;
        log.info(`evt=${liftedEvt} profile=${candidate.profileId} provider=${candidate.provider}`);
        continue;
      }

      const orchestratorFloorAt = Math.max(
        finiteTimestamp(snapshot?.nextRefreshAt) ?? 0,
        finiteTimestamp(snapshot?.refreshIssue?.retryAt) ?? 0,
      );
      const observedAt = finiteTimestamp(snapshot?.observedAt);
      const deferredByOrchestrator =
        orchestratorFloorAt > now && (snapshot?.refreshing === true || (observedAt !== undefined && observedAt < now));
      if (deferredByOrchestrator) {
        recheckState.set(candidate.profileId, {
          anchorAt: candidate.pauseAnchorAt,
          checks: prevState?.checks ?? 0,
          nextCheckAt: Math.max(prevState?.nextCheckAt ?? 0, orchestratorFloorAt),
          lastCheckedAt: now,
        });
        continue;
      }

      const checks = (prevState?.checks ?? 0) + 1;
      recheckState.set(candidate.profileId, {
        anchorAt: candidate.pauseAnchorAt,
        checks,
        nextCheckAt: Math.max(now + computePauseRecheckBackoffMs(checks), orchestratorFloorAt),
        lastCheckedAt: now,
      });
    } catch (err) {
      const checks = (prevState?.checks ?? 0) + 1;
      recheckState.set(candidate.profileId, {
        anchorAt: candidate.pauseAnchorAt,
        checks,
        nextCheckAt: now + computePauseRecheckBackoffMs(checks),
        lastCheckedAt: now,
      });
      failedIds.push(candidate.profileId);
      const failedEvt = PAUSED_ACCOUNT_USAGE_RECHECK_EVENTS.failed;
      log.warn(
        `evt=${failedEvt} profile=${candidate.profileId} provider=${candidate.provider} err=${formatErrorMessage(err)}`,
      );
    }
  }

  return { paused: candidates.length, checked, lifted, deferred, failedIds };
}

/**
 * One single-flight background pass over accounts resting in a long pause.
 * Returns immediately with zero network calls when no account is paused.
 */
export function runPausedAccountUsageRecheck(
  deps: PausedAccountUsageRecheckDeps = {},
  context?: MaintenanceRunContext,
): Promise<PausedAccountUsageRecheckResult> {
  if (inFlightPass) {
    return inFlightPass;
  }
  const pass = executeRecheckPass(deps, context);
  inFlightPass = pass;
  void pass.finally(() => {
    if (inFlightPass === pass) {
      inFlightPass = null;
    }
  });
  return pass;
}

/** Test isolation only. */
export function resetPausedAccountUsageRecheckForTests(): void {
  inFlightPass = null;
  defaultRecheckState.clear();
}

/** Maintenance job for the gateway's sequential scheduler (`gateway/server-maintenance.ts`). */
export function pausedAccountUsageRecheckJob(deps?: PausedAccountUsageRecheckDeps): MaintenanceJob {
  return {
    name: PAUSED_ACCOUNT_USAGE_RECHECK_JOB,
    label: "Paused account usage check",
    description:
      "Checks usage now and then for accounts in a long pause and lifts the pause when a fresh reading shows room.",
    intervalMs: PAUSED_ACCOUNT_USAGE_RECHECK_INTERVAL_MS,
    ceilingMs: PAUSED_ACCOUNT_USAGE_RECHECK_CEILING_MS,
    run: async (context) => {
      const result = await runPausedAccountUsageRecheck(deps, context);
      if (result.failedIds.length > 0) {
        throw new Error(`paused account usage check failed for: ${result.failedIds.join(", ")}`);
      }
    },
  };
}
