import {
  type CompactedSince,
  type IdleCheckFacts,
  type IdleCheckPlan,
  idleAccountChanged,
  idleCheckFromOutcome,
  idleCompactionRequest,
  judgeIdleCheck,
  planIdleCheck,
  staggerDueIdleChecks,
} from "../agents/compaction-idle-timer.js";
import type { IdleCompactionTurn, IdleCompactionTurnObserver } from "../agents/compaction-idle-turns.js";
import type { IdleLastCheck, IdleNextCheck } from "../agents/compaction-idle.js";
import type { SessionCompactionOutcome, SessionCompactionRequest } from "../agents/compaction-request.js";
import { LONGEST_PROMPT_CACHE_LIFETIME_MS } from "../agents/pi-embedded-runner/prompt-cache-lifetime.js";
import type { SessionLastRequest, StoredIdleCompactionFailure } from "../config/sessions/types.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

/**
 * The idle timer (private-repo/1p/plans/session-compaction-strategies/sections/06-idle.md#the-timer).
 *
 * When a turn ends, the session's check is armed from its row: where idle
 * applies and the last measured request is over the idle threshold, it fires
 * a tenth of the route's cache lifetime before the cache's end. A turn queued
 * cancels it. When it fires it checks again. A check that decides to skip
 * opens no compaction episode, so the chat hears nothing of it; one that
 * goes on asks the compaction service to compact on the route of its last
 * reply, which opens one and ends it with its outcome. One attempt, one log
 * line, and the outcome kept for `sessions.compaction.get`. The timers are in
 * memory; after a restart they are armed again from the rows active within
 * the longest cache lifetime, and the checks that fell due meanwhile are
 * spread out a few at a time.
 *
 * This is the shell. Every decision is in agents/compaction-idle-timer.ts,
 * and every effect, the clock included, comes in through the deps
 * (gateway/idle-compaction-live.ts gives the live ones).
 */

const log = createSubsystemLogger("compaction/idle");

/** Sessions whose last check is kept for the read; the oldest goes first. */
export const IDLE_LAST_CHECK_LIMIT = 512;

/** Which step of an idle compaction check failed. */
export type IdleCompactionFailureStep = "read_session" | "compacted_since" | "judge" | "compact" | "compact_run";

/** A session whose last idle compaction check failed and is held from retrying until its next turn. */
export type IdleCompactionFailure = {
  sessionKey: string;
  /** Epoch milliseconds when the check failed. */
  at: number;
  /** The `lastRequest.startedAt` that failed; held until a newer request replaces it. */
  lastRequestStartedAt: number;
  step: IdleCompactionFailureStep;
  reason: string;
  /** Redacted single-line error summary. */
  error: string;
  route?: string;
  episodeId?: string;
};

/** What the timer reads about a session when it arms and when it fires. */
export type IdleSessionSnapshot = {
  /** The row's current transcript. */
  sessionId: string;
  facts: IdleCheckFacts;
  /** The row's transcript, from its live place (run/session-turn-place.ts). */
  transcriptPath: string;
  /** The row's stored last request, when it holds one for that transcript. */
  lastRequest?: SessionLastRequest;
  /** The session's current account for that request's provider (`sessions/session-account.ts`). */
  account?: string;
  /** A persisted failure for the current `lastRequest`, if an earlier attempt failed before a restart. */
  failedCheck?: StoredIdleCompactionFailure;
};

export type IdleCompactionTimerDeps = {
  now: () => number;
  /** Runs `run` after `delayMs`, and returns what cancels it. */
  schedule: (run: () => void, delayMs: number) => () => void;
  /** The session's row read fresh, with what its settings come to; undefined with no row. */
  readSession: (target: IdleCompactionTurn) => IdleSessionSnapshot | undefined;
  /** Optional check for a turn already running or queued on the session, checked before reading the transcript. */
  turnUnderWay?: (params: { sessionId: string; sessionKeys: readonly string[] }) => boolean;
  compactedSince: (params: { transcriptPath: string; startedAt: number }) => CompactedSince;
  /** Optional O(1) indexed fallback when the bounded tail read returns `"unknown"`. */
  compactedSinceIndexed?: (params: {
    sessionKey: string;
    sessionId: string;
    transcriptPath: string;
    startedAt: number;
  }) => CompactedSince;
  /** The compaction service, with no fallback (agents/compaction-request.ts). */
  compact: (request: SessionCompactionRequest) => Promise<SessionCompactionOutcome>;
  /** The sessions with a stored last turn whose rows changed at or after `since`, for the re-arm after a restart. */
  listRecentSessions: (since: number) => Promise<IdleCompactionTurn[]>;
  /** Optional persistence hook called once when a check fails, so restarts remember the failure. */
  onFailure?: (failure: IdleCompactionFailure) => Promise<void> | void;
};

export type IdleCompactionChecks = { nextCheck?: IdleNextCheck; lastCheck?: IdleLastCheck };

/** What a re-arm after a restart found: the rows read, the checks armed, those that fell due meanwhile, and those of them dropped as cold. */
export type IdleRearmSummary = { scanned: number; armed: number; due: number; cold: number };

/** Why every recent check is armed again: a gateway boot, or a change to the configuration's compaction default. */
export type IdleRearmCause = "boot" | "config";

export type IdleCompactionTimer = {
  observer: IdleCompactionTurnObserver;
  /** Arms the session's check from its row, replacing any armed, and says what was decided. */
  arm: (target: IdleCompactionTurn) => IdleCheckPlan;
  cancel: (sessionKey: string) => void;
  /**
   * Arms every recent session's check again from its row, as after a gateway
   * restart or a change to the configuration's default, spreading those that
   * fell due meanwhile (staggerDueIdleChecks).
   */
  rearmAll: (cause?: IdleRearmCause) => Promise<IdleRearmSummary>;
  checks: (sessionKey: string) => IdleCompactionChecks;
  /** Sessions currently held from retrying after a failed idle compaction check, newest last. */
  failures: () => IdleCompactionFailure[];
  /** Resolves once every check that has fired has finished. */
  settled: () => Promise<void>;
  stop: () => void;
};

type Armed = { next: IdleNextCheck; cancel: () => void };

function errorKind(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function summarizeIdleError(error: unknown): string {
  const sanitized = formatErrorMessage(error)
    .replace(/SecretRef\s+"[^"]*"/g, "SecretRef")
    .replace(/\s+/g, " ")
    .trim();
  const base = sanitized || errorKind(error);
  return base.length > 240 ? `${base.slice(0, 239)}…` : base;
}

function isFailureStep(value: string): value is IdleCompactionFailureStep {
  return (
    value === "read_session" ||
    value === "compacted_since" ||
    value === "judge" ||
    value === "compact" ||
    value === "compact_run"
  );
}

function putBounded<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > IDLE_LAST_CHECK_LIMIT) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    map.delete(oldest);
  }
}

export function createIdleCompactionTimer(deps: IdleCompactionTimerDeps): IdleCompactionTimer {
  const armed = new Map<string, Armed>();
  const lastChecks = new Map<string, IdleLastCheck>();
  const failed = new Map<string, IdleCompactionFailure>();
  const inFlight = new Set<Promise<void>>();
  let stopped = false;

  const cancel = (sessionKey: string): void => {
    const key = sessionKey.trim();
    const current = armed.get(key);
    if (current) {
      armed.delete(key);
      current.cancel();
    }
  };

  const record = (key: string, check: IdleLastCheck, route: string | undefined, detail = ""): void => {
    putBounded(lastChecks, key, check);
    log.info(
      `evt=compaction_idle_check outcome=${check.outcome}` +
        (check.reason ? ` reason=${check.reason}` : "") +
        ` session=${key}` +
        (route ? ` route=${route}` : "") +
        detail,
    );
  };

  const recordFailure = (failure: IdleCompactionFailure): void => {
    putBounded(failed, failure.sessionKey, failure);
    putBounded(lastChecks, failure.sessionKey, {
      at: failure.at,
      outcome: "skipped",
      reason: failure.reason,
    });
    // Tagged format so `logs_query` matches by component (`idle-compaction` or
    // `compaction/idle`), event (`idle-compaction-failed`), or level (`warn`).
    log.warn(
      `[idle-compaction] lvl=warn evt=idle-compaction-failed session=${failure.sessionKey}` +
        ` step=${failure.step} reason=${failure.reason}` +
        (failure.route ? ` route=${failure.route}` : "") +
        (failure.episodeId ? ` episode=${failure.episodeId}` : "") +
        ` error=${JSON.stringify(failure.error)}`,
    );
    if (deps.onFailure) {
      try {
        void Promise.resolve(deps.onFailure(failure)).catch(() => {});
      } catch {
        // Persistence errors must never escape the scheduler.
      }
    }
  };

  const runCheck = async (key: string, target: IdleCompactionTurn, next: IdleNextCheck): Promise<void> => {
    const at = deps.now();
    let route: string | undefined;
    let step: IdleCompactionFailureStep = "read_session";
    try {
      const snapshot = deps.readSession(target);
      if (!snapshot) {
        record(key, { at, outcome: "skipped", reason: "no_session" }, undefined);
        return;
      }
      const request = snapshot.lastRequest;
      route = request ? `${request.provider}/${request.model}` : undefined;
      if (
        request?.startedAt === next.lastRequestStartedAt &&
        deps.turnUnderWay?.({ sessionId: snapshot.sessionId, sessionKeys: [key] })
      ) {
        record(key, { at, outcome: "skipped", reason: "turn_under_way" }, route);
        return;
      }
      step = "compacted_since";
      let compactedSince: CompactedSince =
        request?.startedAt === next.lastRequestStartedAt
          ? deps.compactedSince({ transcriptPath: snapshot.transcriptPath, startedAt: request.startedAt })
          : "unknown";
      if (
        compactedSince === "unknown" &&
        request?.startedAt === next.lastRequestStartedAt &&
        deps.compactedSinceIndexed
      ) {
        compactedSince = deps.compactedSinceIndexed({
          sessionKey: key,
          sessionId: snapshot.sessionId,
          transcriptPath: snapshot.transcriptPath,
          startedAt: request.startedAt,
        });
      }
      step = "judge";
      const decision = judgeIdleCheck({
        now: at,
        armedFor: next.lastRequestStartedAt,
        facts: snapshot.facts,
        compactedSince,
      });
      if (!decision.compact || !request) {
        record(key, { at, outcome: "skipped", reason: decision.compact ? "no_last_request" : decision.reason }, route);
        return;
      }
      if (idleAccountChanged({ request, sessionAccount: snapshot.account })) {
        record(key, { at, outcome: "skipped", reason: "account_changed" }, route);
        return;
      }
      step = "compact";
      const outcome = await deps.compact(
        idleCompactionRequest({ sessionKey: key, sessionId: snapshot.sessionId, request }),
      );
      if (outcome.status === "not_compacted" && outcome.reason === "run_failed") {
        recordFailure({
          sessionKey: key,
          at,
          lastRequestStartedAt: next.lastRequestStartedAt,
          step: "compact_run",
          reason: "run_failed",
          error: outcome.error ?? "run_failed",
          ...(route ? { route } : {}),
          ...(outcome.episodeId ? { episodeId: outcome.episodeId } : {}),
        });
        return;
      }
      if (outcome.status === "compacted") {
        failed.delete(key);
      }
      record(
        key,
        idleCheckFromOutcome(outcome, at),
        route,
        "episodeId" in outcome && outcome.episodeId ? ` episode=${outcome.episodeId}` : "",
      );
    } catch (error) {
      recordFailure({
        sessionKey: key,
        at,
        lastRequestStartedAt: next.lastRequestStartedAt,
        step,
        reason: "check_failed",
        error: summarizeIdleError(error),
        ...(route ? { route } : {}),
      });
    }
  };

  const fire = (key: string, target: IdleCompactionTurn, next: IdleNextCheck): void => {
    try {
      const current = armed.get(key);
      // Cancelled, or armed again for another request, since it was scheduled.
      if (!current || current.next !== next || stopped) {
        return;
      }
      armed.delete(key);
      const run: Promise<void> = runCheck(key, target, next)
        .catch((error) => {
          recordFailure({
            sessionKey: key,
            at: deps.now(),
            lastRequestStartedAt: next.lastRequestStartedAt,
            step: "compact",
            reason: "check_failed",
            error: summarizeIdleError(error),
          });
        })
        .finally(() => {
          inFlight.delete(run);
        });
      inFlight.add(run);
    } catch (error) {
      recordFailure({
        sessionKey: key,
        at: deps.now(),
        lastRequestStartedAt: next.lastRequestStartedAt,
        step: "read_session",
        reason: "check_failed",
        error: summarizeIdleError(error),
      });
    }
  };

  const planFor = (key: string, target: IdleCompactionTurn, now: number): IdleCheckPlan => {
    const snapshot = stopped ? undefined : deps.readSession({ ...target, sessionKey: key });
    if (!snapshot) {
      return { arm: false, reason: "no_last_request" };
    }
    const requestStartedAt = snapshot.lastRequest?.startedAt;
    if (requestStartedAt !== undefined) {
      const recordedFailure = failed.get(key);
      if (recordedFailure) {
        if (recordedFailure.lastRequestStartedAt === requestStartedAt) {
          return { arm: false, reason: "previous_attempt_failed" };
        }
        // A newer turn replaced the request that failed: clear the hold.
        failed.delete(key);
      }
      const persistedFailure = snapshot.failedCheck;
      if (persistedFailure && persistedFailure.lastRequestStartedAt === requestStartedAt) {
        putBounded(failed, key, {
          sessionKey: key,
          at: persistedFailure.at,
          lastRequestStartedAt: persistedFailure.lastRequestStartedAt,
          step: isFailureStep(persistedFailure.step) ? persistedFailure.step : "compact_run",
          reason: persistedFailure.reason,
          error: persistedFailure.error ?? persistedFailure.reason,
          ...(persistedFailure.route ? { route: persistedFailure.route } : {}),
          ...(persistedFailure.episodeId ? { episodeId: persistedFailure.episodeId } : {}),
        });
        return { arm: false, reason: "previous_attempt_failed" };
      }
    }
    return planIdleCheck(snapshot.facts, now);
  };

  const scheduleCheck = (key: string, target: IdleCompactionTurn, next: IdleNextCheck, now: number): void => {
    const delayMs = Math.max(0, next.at - now);
    const cancelScheduled = deps.schedule(() => fire(key, { ...target, sessionKey: key }, next), delayMs);
    armed.set(key, { next, cancel: cancelScheduled });
    log.debug(`evt=compaction_idle_armed session=${key} at=${new Date(next.at).toISOString()} delayMs=${delayMs}`);
  };

  const arm = (target: IdleCompactionTurn): IdleCheckPlan => {
    const key = target.sessionKey.trim();
    cancel(key);
    const now = deps.now();
    const plan = planFor(key, target, now);
    if (!plan.arm) {
      log.debug(`evt=compaction_idle_not_armed reason=${plan.reason} session=${key}`);
      return plan;
    }
    scheduleCheck(key, target, { at: plan.at, lastRequestStartedAt: plan.lastRequestStartedAt }, now);
    return plan;
  };

  const rearmAll = async (cause: IdleRearmCause = "boot"): Promise<IdleRearmSummary> => {
    const targets = await deps.listRecentSessions(deps.now() - LONGEST_PROMPT_CACHE_LIFETIME_MS);
    // Read after the scan, so every plan and delay below is from the same instant.
    const now = deps.now();
    let armedCount = 0;
    const due: Array<{ key: string; target: IdleCompactionTurn; lastRequestStartedAt: number; coldAt: number }> = [];
    for (const target of targets) {
      if (stopped) {
        break;
      }
      const key = target.sessionKey.trim();
      try {
        cancel(key);
        const plan = planFor(key, target, now);
        if (!plan.arm) {
          continue;
        }
        if (plan.at > now) {
          scheduleCheck(key, target, { at: plan.at, lastRequestStartedAt: plan.lastRequestStartedAt }, now);
          armedCount += 1;
        } else {
          // It fell due while the gateway was down: it waits for its place below.
          due.push({ key, target, lastRequestStartedAt: plan.lastRequestStartedAt, coldAt: plan.coldAt });
        }
      } catch (error) {
        log.warn(`evt=compaction_idle_arm_failed event=rearm session=${key} error=${errorKind(error)}`);
      }
    }
    let cold = 0;
    for (const slot of staggerDueIdleChecks(due, now)) {
      if ("cold" in slot) {
        cold += 1;
        continue;
      }
      const { key, target, lastRequestStartedAt } = slot.check;
      scheduleCheck(key, target, { at: slot.at, lastRequestStartedAt }, now);
      armedCount += 1;
    }
    log.info(
      `evt=compaction_idle_rearmed cause=${cause} scanned=${targets.length} armed=${armedCount} due=${due.length} cold=${cold}`,
    );
    return { scanned: targets.length, armed: armedCount, due: due.length, cold };
  };

  const safely = (event: string, run: () => void): void => {
    try {
      run();
    } catch (error) {
      log.warn(`evt=compaction_idle_arm_failed event=${event} error=${errorKind(error)}`);
    }
  };

  return {
    observer: {
      turnQueued: (turn) => safely("turn_queued", () => cancel(turn.sessionKey)),
      turnEnded: (turn) => safely("turn_ended", () => void arm(turn)),
    },
    arm,
    cancel,
    rearmAll,
    checks: (sessionKey) => {
      const key = sessionKey.trim();
      const next = armed.get(key)?.next;
      const last = lastChecks.get(key);
      return { ...(next ? { nextCheck: next } : {}), ...(last ? { lastCheck: last } : {}) };
    },
    failures: () => Array.from(failed.values(), (entry) => ({ ...entry })),
    settled: async () => {
      while (inFlight.size > 0) {
        await Promise.allSettled(inFlight);
      }
    },
    stop: () => {
      stopped = true;
      for (const current of armed.values()) {
        current.cancel();
      }
      armed.clear();
    },
  };
}
