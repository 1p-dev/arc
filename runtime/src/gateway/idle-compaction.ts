import {
  type CompactedSince,
  type IdleCheckFacts,
  type IdleCheckPlan,
  idleCheckFromOutcome,
  idleCompactionRequest,
  judgeIdleCheck,
  planIdleCheck,
} from "../agents/compaction-idle-timer.js";
import {
  type IdleCompactionTurn,
  type IdleCompactionTurnObserver,
  setIdleCompactionTurnObserver,
} from "../agents/compaction-idle-turns.js";
import type { IdleLastCheck, IdleNextCheck } from "../agents/compaction-idle.js";
import type { SessionCompactionOutcome, SessionCompactionRequest } from "../agents/compaction-request.js";
import { LONGEST_PROMPT_CACHE_LIFETIME_MS } from "../agents/pi-embedded-runner/prompt-cache-lifetime.js";
import type { SessionLastTurn } from "../agents/pi-embedded-runner/run/session-last-turn.js";
import type { SessionLastRequest } from "../config/sessions/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/**
 * The idle timer (private-repo/1p/plans/session-compaction-strategies/sections/06-idle.md#the-timer).
 *
 * When a turn ends, the session's check is armed from its row: where idle
 * applies and the last measured request is over the idle threshold, it fires
 * a tenth of the route's cache lifetime before the cache's end. A turn queued
 * cancels it. When it fires it checks again, and compacts the session on the
 * route of its last reply through the compaction service, or skips: one
 * attempt, nothing written to the chat, one log line, and the outcome kept
 * for `sessions.compaction.get`. The timers are in memory; after a restart
 * they are armed again from the rows active within the longest cache lifetime.
 *
 * This is the shell. Every decision is in agents/compaction-idle-timer.ts,
 * and every effect, the clock included, comes in through the deps
 * (gateway/idle-compaction-live.ts gives the live ones).
 */

const log = createSubsystemLogger("compaction/idle");

/** Sessions whose last check is kept for the read; the oldest goes first. */
export const IDLE_LAST_CHECK_LIMIT = 512;

/** What the timer reads about a session when it arms and when it fires. */
export type IdleSessionSnapshot = {
  /** The row's current transcript. */
  sessionId: string;
  facts: IdleCheckFacts;
  /** The row's stored last turn and its request, when it holds one for that transcript. */
  stored?: { turn: SessionLastTurn; request: SessionLastRequest };
};

export type IdleCompactionTimerDeps = {
  now: () => number;
  /** Runs `run` after `delayMs`, and returns what cancels it. */
  schedule: (run: () => void, delayMs: number) => () => void;
  /** The session's row read fresh, with what its settings come to; undefined with no row. */
  readSession: (target: IdleCompactionTurn) => IdleSessionSnapshot | undefined;
  compactedSince: (params: { transcriptPath: string; startedAt: number }) => CompactedSince;
  /** The compaction service, with no fallback (agents/compaction-request.ts). */
  compact: (request: SessionCompactionRequest) => Promise<SessionCompactionOutcome>;
  /** The sessions with a stored last turn whose rows changed at or after `since`, for the re-arm after a restart. */
  listRecentSessions: (since: number) => Promise<IdleCompactionTurn[]>;
};

export type IdleCompactionChecks = { nextCheck?: IdleNextCheck; lastCheck?: IdleLastCheck };

export type IdleCompactionTimer = {
  observer: IdleCompactionTurnObserver;
  /** Arms the session's check from its row, replacing any armed, and says what was decided. */
  arm: (target: IdleCompactionTurn) => IdleCheckPlan;
  cancel: (sessionKey: string) => void;
  /** Arms every recent session's check again from its row, as after a gateway restart. */
  rearmAll: () => Promise<{ scanned: number; armed: number }>;
  checks: (sessionKey: string) => IdleCompactionChecks;
  /** Resolves once every check that has fired has finished. */
  settled: () => Promise<void>;
  stop: () => void;
};

type Armed = { next: IdleNextCheck; cancel: () => void };

function errorKind(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

export function createIdleCompactionTimer(deps: IdleCompactionTimerDeps): IdleCompactionTimer {
  const armed = new Map<string, Armed>();
  const lastChecks = new Map<string, IdleLastCheck>();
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
    lastChecks.delete(key);
    lastChecks.set(key, check);
    while (lastChecks.size > IDLE_LAST_CHECK_LIMIT) {
      const oldest = lastChecks.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      lastChecks.delete(oldest);
    }
    log.info(
      `evt=compaction_idle_check outcome=${check.outcome}` +
        (check.reason ? ` reason=${check.reason}` : "") +
        ` session=${key}` +
        (route ? ` route=${route}` : "") +
        detail,
    );
  };

  const runCheck = async (key: string, target: IdleCompactionTurn, next: IdleNextCheck): Promise<void> => {
    const at = deps.now();
    let route: string | undefined;
    try {
      const snapshot = deps.readSession(target);
      if (!snapshot) {
        record(key, { at, outcome: "skipped", reason: "no_session" }, undefined);
        return;
      }
      const stored = snapshot.stored;
      route = stored ? `${stored.request.provider}/${stored.request.model}` : undefined;
      const compactedSince: CompactedSince =
        stored?.request.startedAt === next.lastRequestStartedAt
          ? deps.compactedSince({ transcriptPath: stored.turn.sessionFile, startedAt: stored.request.startedAt })
          : "unknown";
      const decision = judgeIdleCheck({
        now: at,
        armedFor: next.lastRequestStartedAt,
        facts: snapshot.facts,
        compactedSince,
      });
      if (!decision.compact || !stored) {
        record(key, { at, outcome: "skipped", reason: decision.compact ? "no_last_request" : decision.reason }, route);
        return;
      }
      const outcome = await deps.compact(
        idleCompactionRequest({
          sessionKey: key,
          sessionId: snapshot.sessionId,
          turn: stored.turn,
          request: stored.request,
        }),
      );
      record(
        key,
        idleCheckFromOutcome(outcome, at),
        route,
        "episodeId" in outcome && outcome.episodeId ? ` episode=${outcome.episodeId}` : "",
      );
    } catch (error) {
      record(key, { at, outcome: "skipped", reason: "check_failed" }, route, ` error=${errorKind(error)}`);
    }
  };

  const fire = (key: string, target: IdleCompactionTurn, next: IdleNextCheck): void => {
    const current = armed.get(key);
    // Cancelled, or armed again for another request, since it was scheduled.
    if (!current || current.next !== next || stopped) {
      return;
    }
    armed.delete(key);
    const run: Promise<void> = runCheck(key, target, next).finally(() => {
      inFlight.delete(run);
    });
    inFlight.add(run);
  };

  const arm = (target: IdleCompactionTurn): IdleCheckPlan => {
    const key = target.sessionKey.trim();
    cancel(key);
    const now = deps.now();
    const snapshot = stopped ? undefined : deps.readSession({ ...target, sessionKey: key });
    const plan: IdleCheckPlan = snapshot
      ? planIdleCheck(snapshot.facts, now)
      : { arm: false, reason: "no_last_request" };
    if (!plan.arm) {
      log.debug(`evt=compaction_idle_not_armed reason=${plan.reason} session=${key}`);
      return plan;
    }
    const next: IdleNextCheck = { at: plan.at, lastRequestStartedAt: plan.lastRequestStartedAt };
    const delayMs = Math.max(0, plan.at - now);
    const cancelScheduled = deps.schedule(() => fire(key, { ...target, sessionKey: key }, next), delayMs);
    armed.set(key, { next, cancel: cancelScheduled });
    log.debug(`evt=compaction_idle_armed session=${key} at=${new Date(plan.at).toISOString()} delayMs=${delayMs}`);
    return plan;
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
    rearmAll: async () => {
      const targets = await deps.listRecentSessions(deps.now() - LONGEST_PROMPT_CACHE_LIFETIME_MS);
      let armedCount = 0;
      for (const target of targets) {
        if (stopped) {
          break;
        }
        try {
          armedCount += arm(target).arm ? 1 : 0;
        } catch (error) {
          log.warn(`evt=compaction_idle_arm_failed event=rearm session=${target.sessionKey} error=${errorKind(error)}`);
        }
      }
      log.info(`evt=compaction_idle_rearmed scanned=${targets.length} armed=${armedCount}`);
      return { scanned: targets.length, armed: armedCount };
    },
    checks: (sessionKey) => {
      const key = sessionKey.trim();
      const next = armed.get(key)?.next;
      const last = lastChecks.get(key);
      return { ...(next ? { nextCheck: next } : {}), ...(last ? { lastCheck: last } : {}) };
    },
    settled: async () => {
      while (inFlight.size > 0) {
        await Promise.allSettled([...inFlight]);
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

const running = resolveGlobalSingleton(Symbol.for("player-one.idleCompactionTimer"), () => ({
  timer: undefined as IdleCompactionTimer | undefined,
}));

/** Makes the timer the gateway's: turns reach it and the read shows its checks. Returns what stops it. */
export function installIdleCompactionTimer(timer: IdleCompactionTimer): () => void {
  running.timer?.stop();
  running.timer = timer;
  const clearObserver = setIdleCompactionTurnObserver(timer.observer);
  return () => {
    clearObserver();
    timer.stop();
    if (running.timer === timer) {
      running.timer = undefined;
    }
  };
}

/** The next and last idle check of a session under any of its keys, for `sessions.compaction.get`. */
export function readIdleCompactionChecks(sessionKeys: readonly string[]): IdleCompactionChecks {
  const timer = running.timer;
  if (!timer) {
    return {};
  }
  let found: IdleCompactionChecks = {};
  for (const key of sessionKeys) {
    const checks = timer.checks(key);
    found = { ...checks, ...found };
  }
  return found;
}
