import type { AbortReason } from "../agents/abort-reason.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/**
 * Stop the runs the gateway is serving for one session, from code that is not
 * a gateway request: a session above it stopping it (`subagent-control.ts`).
 *
 * WHY THIS IS NOT `abortEmbeddedPiRun` ALONE. That aborts the run with no
 * reason and leaves the gateway's own record of the run untouched, so a
 * helper its manager stopped was written up as "LLM request failed", and its
 * chat read as running until the run's teardown let go, 30 s later (arc live
 * test on mai, 2026-11-10). The operator's Stop button never showed either,
 * because it goes through `abortChatRunById`: the run's signal aborts with a
 * structured reason, the run is marked aborted so its last frame is recorded
 * as a stop rather than a failure, it leaves the abort-controller map that
 * `chat.activity` reads for "running", and the chat hears `aborted`. This is
 * that same stop, minus the transcript notice, which belongs to the operator's
 * own Stop.
 *
 * Only the gateway holds that state, so it registers the stop when it starts
 * (`server.impl.ts`). Without a gateway (the CLI, most tests) nothing is
 * registered and this stops nothing; the caller's embedded abort still runs.
 */
export type SessionRunStop = (params: { sessionKey: string; stopReason: string; abortReason: AbortReason }) => string[];

const state = resolveGlobalSingleton<{ stop?: SessionRunStop }>(Symbol.for("player-one.sessionRunStop"), () => ({}));

/** The gateway's stop; returns the release, which clears it only while it is still the registered one. */
export function registerSessionRunStop(stop: SessionRunStop): () => void {
  state.stop = stop;
  return () => {
    if (state.stop === stop) {
      state.stop = undefined;
    }
  };
}

/** Whether a gateway has registered its stop; for the test that pins the wiring. */
export const __testing = {
  isRegistered: (): boolean => state.stop !== undefined,
};

/** Stop this session's gateway runs; the run ids stopped, none when no gateway is up. */
export function stopGatewaySessionRuns(params: {
  sessionKey: string;
  stopReason: string;
  abortReason: AbortReason;
}): string[] {
  return state.stop?.(params) ?? [];
}
