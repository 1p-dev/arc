import { listRunningSessions } from "../agents/bash-process-registry.js";
import {
  noticeSessionEnd,
  type SessionEndFacts,
  type SessionEndNotice,
  type SessionEndNoticeDeps,
  type SessionEndRow,
  outcomeWaitsOnWork,
} from "../agents/session-end-notice.js";
import { countUnclaimedSessionInputsForSession } from "../agents/session-input/store.js";
import { deliverGatewaySessionInput } from "../agents/session-input/system-delivery.js";
import { pendingReasons, type PendingReason } from "../agents/session-pending-work.js";
import { getSubagentRunByChildSessionKey } from "../agents/subagent-registry.js";
import { writeLifecycleTaskEvent } from "../journal/lifecycle-events.js";
import { listActiveLockRows } from "../locks/store.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger } from "../logging/tagged-log.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { isAcpSessionKey } from "../routing/session-key.js";
import { isTeamExcludedSessionKey, leadKeyOf } from "../sessions/session-lineage.js";
import { listSessionsBelow, MAX_SUBTREE_DEPTH } from "../sessions/session-subtree.js";
import { gatewaySessionWakes } from "./session-run-stop.js";
import { loadSessionEntry } from "./session-utils.js";
import { appendSystemEntryInSessionLane } from "./system-entry.js";

/**
 * The gateway's side of a manager hearing that a session below it ended
 * (`agents/session-end-notice.ts`): the reads the decision needs, the two ways
 * the line is written, and the hooks that call it. Every hook is a
 * convenience: a failure is logged and never reaches the run, the halt, the
 * boot or the delete it came from.
 */

export const SESSION_END_EVENTS = {
  told: "session-end-told",
  failed: "session-end-failed",
} as const;

let taggedLog: ReturnType<typeof createTaggedLogger> | undefined;
function log() {
  taggedLog ??= createTaggedLogger(createSubsystemLogger("gateway/session-end"), "session-end");
  return taggedLog;
}

/** Keys told in this process, newest last; the lead's queue and transcript dedupe across a restart. */
const TOLD_MAX = 2_000;
const told = new Set<string>();

function claimOnce(key: string): boolean {
  if (told.has(key)) {
    return false;
  }
  told.add(key);
  if (told.size > TOLD_MAX) {
    const oldest = told.values().next().value;
    if (oldest !== undefined) {
      told.delete(oldest);
    }
  }
  return true;
}

/**
 * Sessions being closed: the delete stops a live run before it removes the
 * row, and that run's end must not be told as a death beside the close.
 */
const CLOSING_MS = 60_000;
const closing = new Map<string, number>();

export function markSessionClosing(sessionKey: string, now: number = Date.now()): void {
  for (const [key, until] of closing) {
    if (until <= now) {
      closing.delete(key);
    }
  }
  closing.set(sessionKey, now + CLOSING_MS);
}

function isClosing(sessionKey: string): boolean {
  const until = closing.get(sessionKey);
  return until !== undefined && until > Date.now();
}

function readSafely<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    // A probe that cannot read never silences the notice: a line too many
    // costs less than a manager never told.
    return fallback;
  }
}

/** What the session still has going, read without touching any of it. */
async function pendingWorkOf(sessionKey: string): Promise<readonly PendingReason[]> {
  const now = Date.now();
  const wakes = await gatewaySessionWakes(sessionKey).catch(() => [] as string[]);
  return pendingReasons({
    runBelow: readSafely(
      () =>
        listSessionsBelow({ sessionKey, maxDepth: MAX_SUBTREE_DEPTH }).nodes.some((node) => node.state === "running"),
      false,
    ),
    wakes: wakes.length,
    commands: readSafely(
      () =>
        listRunningSessions().filter((process) => !process.exited && process.sessionKey?.trim() === sessionKey).length,
      0,
    ),
    queuedInputs: readSafely(() => countUnclaimedSessionInputsForSession(getPlayerOneDb(), sessionKey, now), 0),
    lockWaits: readSafely(
      () => listActiveLockRows().filter((row) => row.sessionKey === sessionKey && row.state === "waiting").length,
      0,
    ),
  });
}

/** A `sessions_spawn` run, whose end its announce tells, or a coding harness, whose relay does. */
function hasItsOwnTelling(sessionKey: string, row: SessionEndRow): boolean {
  return getSubagentRunByChildSessionKey(sessionKey) !== null || Boolean(row.acp) || isAcpSessionKey(sessionKey);
}

/**
 * A session a `teammate` start made, placed or not: below a lead, in a team,
 * and with no announce or relay of its own. Its runs are on the journal's
 * record (`journal/lifecycle-events.ts`).
 */
export function isTeammateSession(sessionKey: string, row: SessionEndRow | undefined): boolean {
  return Boolean(
    row &&
    leadKeyOf(row) &&
    !isTeamExcludedSessionKey(sessionKey) &&
    !readSafely(() => hasItsOwnTelling(sessionKey, row), true),
  );
}

export function gatewaySessionEndDeps(): SessionEndNoticeDeps {
  return {
    readRow: (sessionKey) => loadSessionEntry(sessionKey).entry ?? undefined,
    toldElsewhere: (sessionKey, row, outcome) => outcomeWaitsOnWork(outcome) && hasItsOwnTelling(sessionKey, row),
    isClosing,
    pendingWork: pendingWorkOf,
    claimOnce,
    write: async (notice: SessionEndNotice) => {
      const written = await appendSystemEntryInSessionLane({
        sessionKey: notice.leadKey,
        type: "session-end",
        text: notice.text,
        data: notice.data,
        idempotencyKey: notice.idempotencyKey,
      });
      if (!written.ok) {
        throw new Error(written.error ?? "the line was not written");
      }
    },
    wake: async (notice: SessionEndNotice) => {
      await deliverGatewaySessionInput({
        sessionKey: notice.leadKey,
        idempotencyKey: notice.idempotencyKey,
        input: { kind: "system", type: "session-end", text: notice.text, data: notice.data },
      });
    },
  };
}

/** Tell the session's lead it ended, was stopped, died or was closed; never throws. */
export async function noticeGatewaySessionEnd(
  facts: SessionEndFacts,
  deps: SessionEndNoticeDeps = gatewaySessionEndDeps(),
): Promise<void> {
  try {
    const decision = await noticeSessionEnd(facts, deps);
    if (decision.tell) {
      log().info(
        {
          evt: SESSION_END_EVENTS.told,
          session: facts.sessionKey,
          lead: decision.leadKey,
          outcome: facts.outcome,
          wake: decision.wake,
        },
        "told a manager that a session below it ended",
      );
    }
  } catch (error) {
    log().warn(
      { evt: SESSION_END_EVENTS.failed, session: facts.sessionKey, outcome: facts.outcome, error: String(error) },
      "could not tell the manager that a session below it ended",
    );
  }
}

/**
 * Boot recovery gave a run up (`active-runs.ts`): too old to resume, or the
 * gateway kept dying under it. Its session died with the gateway, and no end
 * of its run was ever recorded, so the journal gets the run's failure here
 * and the session's lead is told.
 */
export async function noticeRecoveryGaveUp(run: { sessionKey: string; runId: string }): Promise<void> {
  const loaded = readSafely(() => loadSessionEntry(run.sessionKey), undefined);
  const row = loaded?.entry;
  if (!loaded || !row) {
    return;
  }
  const sessionKey = loaded.canonicalKey;
  await writeLifecycleTaskEvent({
    sessionKey,
    entry: row,
    event: { runId: run.runId, data: { phase: "error" } },
    teammate: isTeammateSession(sessionKey, row),
  });
  await noticeGatewaySessionEnd({
    sessionKey,
    outcome: "died",
    died: "restart",
    at: Date.now(),
    runId: run.runId,
    row,
  });
}

/** A halt stopped this session, the top of its branch (`agents/session-branch-halt.ts`); absent, the operator did. */
export async function noticeHaltedSessionStopped(params: {
  sessionKey: string;
  stopperKey?: string;
  stoppedAtMs: number;
}): Promise<void> {
  await noticeGatewaySessionEnd({
    sessionKey: params.sessionKey,
    outcome: "stopped",
    at: params.stoppedAtMs,
    stoppedBy: params.stopperKey ?? "operator",
  });
}

/** The session was moved to the Trash; `row` is its row as it was, since it is gone now. */
export async function noticeSessionClosed(params: {
  sessionKey: string;
  row: SessionEndRow | undefined;
}): Promise<void> {
  await noticeGatewaySessionEnd({
    sessionKey: params.sessionKey,
    outcome: "closed",
    at: Date.now(),
    ...(params.row ? { row: params.row } : {}),
  });
}
