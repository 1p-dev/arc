/**
 * The rules for the session that holds a label a start names
 * (`label-takeover.ts` plans, `label-claim.ts` claims): whether it has ended,
 * whether a turn of it is going or about to, how it ended, and the sentences
 * that name what to do when it keeps the label.
 */
import type { SessionEntry } from "../../config/sessions.js";

/** How a holder's hold on its position ended. */
export type HolderEnding = "halted" | "stopped" | "failed" | "timed out";

/** The stored outcomes that end a session's hold on its position. */
const STOPPED_STATUSES: ReadonlySet<SessionEntry["status"]> = new Set(["killed", "failed", "timeout"]);

/**
 * Has the session holding a label ended? No live run, and the store says its
 * last run was stopped, failed or timed out, a stop was recorded on a run the
 * gateway never saw end, or a manager's stop halted it, idle or not (arc lane
 * F: a halt is recorded beside the status, which stays `done` for a session
 * that was idle). A kill halts the session it names even when it had finished
 * its turn (`session-branch-halt.ts`, `endsSelf`), so a killed session has
 * ended. NOT a finished turn: every normal turn end writes `done`, and an idle
 * session still holds its position and wakes on the next message (review of
 * lane D, must-fix 1). A coding-harness session keeps its own state
 * outside this store, so it is never taken from.
 */
export function holderHasEnded(entry: SessionEntry, runActive: boolean): boolean {
  if (runActive || entry.acp) {
    return false;
  }
  return entry.abortedLastRun === true || STOPPED_STATUSES.has(entry.status) || typeof entry.haltedAt === "number";
}

/**
 * Is a turn of the holder going or about to: a live run, or one on its way to
 * its start, being prepared or waiting for a lane or a turn place
 * (`pi-embedded-runner/session-turn-coming.ts`). Such a turn ends nothing: the
 * session starts again as soon as its way is free.
 */
export function holderRunLive(
  holder: { sessionKey: string; entry: Pick<SessionEntry, "sessionId"> },
  deps: {
    isRunActive: (sessionId: string) => boolean;
    isRunQueued: (session: { sessionKey: string; sessionId?: string }) => boolean;
  },
): boolean {
  const sessionId = holder.entry.sessionId;
  return (
    Boolean(sessionId && deps.isRunActive(sessionId)) ||
    deps.isRunQueued({ sessionKey: holder.sessionKey, ...(sessionId ? { sessionId } : {}) })
  );
}

/** How an ended holder ended: a manager's halt first, since it is recorded beside the status. */
export function holderEnding(entry: SessionEntry): HolderEnding {
  if (typeof entry.haltedAt === "number") {
    return "halted";
  }
  return entry.status === "failed" ? "failed" : entry.status === "timeout" ? "timed out" : "stopped";
}

export const stillRunning = (label: string) =>
  `label already in use: ${label}. The session holding it is below you and still running: stop it first (oc_subagents action=kill), with alone: true if the sessions below it are to carry on and come under the new one, or choose another label.`;

/** A stopped holder whose turn has not gone: one that was just cut is ending, one the stop came too early for starts. */
const stoppedWithTurn = (label: string) =>
  `label already in use: ${label}. The session holding it is below you and was stopped, but a turn of it is still ending or starting: start again in a moment, and if this answer comes again, stop it again first (oc_subagents action=kill, with alone: true if the sessions below it are to carry on and come under the new one).`;

/** Why a holder below keeps its position, in words that name what to do, or undefined when it has ended. */
export function holderRefusal(label: string, entry: SessionEntry, runActive: boolean): string | undefined {
  if (holderHasEnded(entry, runActive)) {
    return undefined;
  }
  if (entry.acp) {
    return `label already in use: ${label}. A coding-harness session below you holds it; choose another label.`;
  }
  if (runActive && typeof entry.haltedAt === "number") {
    return stoppedWithTurn(label);
  }
  if (runActive || entry.status === "running") {
    return stillRunning(label);
  }
  return `label already in use: ${label}. The session holding it is below you and is idle, not stopped: it still holds its position and wakes when messaged (teammate action=send). Message it, or kill it (oc_subagents action=kill, with alone: true if the sessions below it are to carry on and come under the new one) and start again to replace it, or choose another label.`;
}

export const beingHalted = (label: string) =>
  `label already in use: ${label}. The session holding it is being halted right now; start again in a moment.`;

/**
 * A start refused over a label another session holds, naming that session,
 * so the refusal's result names it rather than the new session, which was
 * never kept (protocol test 5b).
 */
export class LabelHeldError extends Error {
  constructor(
    message: string,
    readonly holderKey?: string,
  ) {
    super(message);
    this.name = "LabelHeldError";
  }
}
