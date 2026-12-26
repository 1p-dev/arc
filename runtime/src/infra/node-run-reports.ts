import { resolveGlobalMap } from "../shared/global-singleton.js";

/**
 * One report per `system.run` on a paired computer.
 *
 * The computer tells of a finished command twice: in its answer to the call, and in an `exec.finished` or `exec.denied`
 * event, which it sends first. While the exec tool waits for the answer, the event is held here. The answer makes it
 * superfluous; an answer that is lost (it timed out, the connection broke, the turn was stopped) makes it the only true
 * report, so it is delivered then, or when it comes.
 *
 * Kept in memory and on `globalThis`, for the reason `node-shell-runs.ts` is. A restart forgets the wait together with
 * the answer, so an event that comes after it is delivered.
 */
const NODE_RUN_REPORTS_KEY = Symbol.for("player-one.nodeRun.reports");

/** How long an answered run is remembered, for a computer that sends its event after the answer. */
const LATE_EVENT_MS = 60_000;

type AwaitedRun = { answered: boolean; heldReport?: () => void };

const awaitedRuns = resolveGlobalMap<string, AwaitedRun>(NODE_RUN_REPORTS_KEY);

/**
 * Which run, on which computer, for which chat. An event has to match in all three to be held: one that doesn't is
 * delivered, so a mismatch can show a result twice but never lose one.
 */
export type NodeRunRef = { nodeId: string; sessionKey: string; runId: string };

const keyOf = (run: NodeRunRef) => JSON.stringify([run.nodeId, run.sessionKey, run.runId]);

/** Say that a run's answer is waited for; call the returned function once, with how the wait ended. */
export function awaitNodeRunAnswer(ref: NodeRunRef): (outcome: "answered" | "lost") => void {
  const key = keyOf(ref);
  const run: AwaitedRun = { answered: false };
  awaitedRuns.set(key, run);
  const forget = () => {
    if (awaitedRuns.get(key) === run) {
      awaitedRuns.delete(key);
    }
  };
  return (outcome) => {
    if (outcome === "lost") {
      forget();
      run.heldReport?.();
      return;
    }
    run.answered = true;
    run.heldReport = undefined;
    setTimeout(forget, LATE_EVENT_MS).unref();
  };
}

/** True when the run's answer is waited for or came: `deliver` is then called only if that answer is lost. */
export function holdNodeRunReport(ref: NodeRunRef, deliver: () => void): boolean {
  const run = awaitedRuns.get(keyOf(ref));
  if (!run) {
    return false;
  }
  if (!run.answered) {
    run.heldReport ??= deliver;
  }
  return true;
}

export function resetNodeRunReportsForTests(): void {
  awaitedRuns.clear();
}
