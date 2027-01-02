import type { AbortReason } from "../agents/abort-reason.js";
import type { SessionQuieted } from "../agents/session-branch-halt.js";
import type { HaltedWake } from "../agents/session-wakes.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { WakesTakenOver } from "./session-wake-jobs.js";

/**
 * What a manager's stop does to a session that only the gateway can do, from
 * code that is not a gateway request (`subagent-control.ts`).
 *
 * Stopping its runs. WHY THIS IS NOT `abortEmbeddedPiRun` ALONE. That aborts
 * the run with no reason and leaves the gateway's own record of the run
 * untouched, so a helper its manager stopped was written up as "LLM request
 * failed", and its chat read as running until the run's teardown let go, 30 s
 * later (arc live test on mai, 2026-11-10). The operator's Stop button never
 * showed either, because it goes through `abortChatRunById`: the run's signal
 * aborts with a structured reason, the run is marked aborted so its last frame
 * is recorded as a stop rather than a failure, it leaves the abort-controller
 * map that `chat.activity` reads for "running", and the chat hears `aborted`.
 * This is that same stop, minus the operator's own transcript notice.
 *
 * Keeping it stopped (`agents/session-branch-halt.ts`): removing the wakes the
 * session set from the scheduler and dropping the inputs queued for it before
 * the halt, and queueing the manager's stop notice into its transcript behind
 * its stopped run, unless one it has not read is already there.
 *
 * Only the gateway holds that state, so it registers the stopper when it
 * starts (`server.impl.ts`). Without a gateway (the CLI, most tests) nothing is
 * registered and none of this does anything; the caller's embedded abort still
 * runs.
 */
export type SessionStopper = {
  /** Abort the session's gateway runs; the run ids stopped. */
  stopRuns: (params: {
    sessionKey: string;
    stopReason: string;
    abortReason: AbortReason;
    /** Leave runs still waiting in a lane untouched so a steer restart gives them back to the queue. */
    skipQueuedRuns?: boolean;
  }) => string[];
  /**
   * Cut a coding harness's running turn, wherever it was started from; the
   * harness keeps its session (`AcpSessionManager.cancelTurnForStop`). True
   * when a turn was running.
   */
  cancelHarnessTurn: (sessionKey: string) => boolean;
  /**
   * End the processes a coding harness keeps between turns, its own adapter process included, and keep its session
   * to resume (`AcpSessionManager.endSessionProcesses`): a halted session's, so it holds no process stream on a paired
   * computer. True when the gateway held a runtime for it.
   */
  endHarnessProcesses?: (sessionKey: string) => boolean;
  /** Remove the wakes the session set (`agents/session-wakes.ts`) and drop its inputs queued before the halt. */
  quiet: (sessionKey: string, haltedAtMs: number) => Promise<SessionQuieted>;
  /** Queue a manager-stop entry into the session's transcript, behind its stopped run; returns once queued. */
  recordStop: (params: { sessionKey: string; text: string; idempotencyKey: string }) => Promise<void>;
  /**
   * The wakes the session set that `quiet` would remove, read without
   * removing them: the notice that a session below a manager ended says
   * nothing while one is set (`agents/session-end-notice.ts`).
   */
  wakesOf?: (sessionKey: string) => Promise<string[]>;
  /**
   * What the halt took, given back to the session that takes the halted
   * one's position over (`agents/team-chat/position-takeover.ts`): the wakes
   * its halt removed, set again, and the live wakes of one that ended without
   * a halt, moved (`session-wake-jobs.ts`). The gateway always gives it;
   * the stand-ins tests register for a halt need not.
   */
  takeOverWakes?: (params: {
    fromKey: string;
    toKey: string;
    halted: readonly HaltedWake[];
  }) => Promise<WakesTakenOver>;
};

const state = resolveGlobalSingleton<{ stopper?: SessionStopper }>(Symbol.for("player-one.sessionRunStop"), () => ({}));

/** The gateway's stopper; returns the release, which clears it only while it is still the registered one. */
export function registerSessionStopper(stopper: SessionStopper): () => void {
  state.stopper = stopper;
  return () => {
    if (state.stopper === stopper) {
      state.stopper = undefined;
    }
  };
}

/** Whether a gateway has registered its stopper; for the test that pins the wiring. */
export const __testing = {
  isRegistered: (): boolean => state.stopper !== undefined,
};

/** Stop this session's gateway runs; the run ids stopped, none when no gateway is up. */
export function stopGatewaySessionRuns(params: {
  sessionKey: string;
  stopReason: string;
  abortReason: AbortReason;
  skipQueuedRuns?: boolean;
}): string[] {
  return state.stopper?.stopRuns(params) ?? [];
}

/** Cut this coding harness's running turn; false when none ran or no gateway is up. */
export function cancelGatewayHarnessTurn(sessionKey: string): boolean {
  return state.stopper?.cancelHarnessTurn(sessionKey) ?? false;
}

/** End this halted harness session's processes between turns; false when none was held or no gateway is up. */
export function endGatewayHarnessProcesses(sessionKey: string): boolean {
  return state.stopper?.endHarnessProcesses?.(sessionKey) ?? false;
}

/** Quiet this halted session; nothing removed when no gateway is up. */
export async function quietGatewaySession(sessionKey: string, haltedAtMs: number): Promise<SessionQuieted> {
  return (await state.stopper?.quiet(sessionKey, haltedAtMs)) ?? { wakes: [], queuedInputs: 0 };
}

/** The wakes this session set, untouched; none when no gateway is up. */
export async function gatewaySessionWakes(sessionKey: string): Promise<string[]> {
  return (await state.stopper?.wakesOf?.(sessionKey)) ?? [];
}

/**
 * Give the session that took a position over its last holder's wakes. With no
 * gateway up nothing can be scheduled, so every wake its halt removed is
 * handed back as not passed on, for the new session to set itself.
 */
export async function takeOverGatewaySessionWakes(params: {
  fromKey: string;
  toKey: string;
  halted: readonly HaltedWake[];
}): Promise<WakesTakenOver> {
  return (
    (await state.stopper?.takeOverWakes?.(params)) ?? {
      set: [],
      rebound: [],
      passed: [],
      failed: [...params.halted],
      stuck: [],
      liveUnread: true,
    }
  );
}

/** Queue the manager's stop notice for this session; nothing when no gateway is up. */
export async function recordGatewaySessionStop(params: {
  sessionKey: string;
  text: string;
  idempotencyKey: string;
}): Promise<void> {
  await state.stopper?.recordStop(params);
}
