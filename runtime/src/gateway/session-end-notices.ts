import { listRunningSessions } from "../agents/bash-process-registry.js";
import { listActiveEmbeddedRuns } from "../agents/pi-embedded-runner/runs.js";
import {
  noticeSessionEnd,
  type SessionEndFacts,
  type SessionEndNotice,
  type SessionEndNoticeDeps,
  type SessionEndRow,
  outcomeWaitsOnWork,
} from "../agents/session-end-notice.js";
import { countWaitingSessionInputsForSession } from "../agents/session-input/store.js";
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
 * row, and that run's end must not be told as a death beside the close. The
 * mark covers that one end and is gone once it is read, so a delete that
 * fails afterwards silences nothing else; unread, it lapses after the
 * cleanup's own wait for the run (15 s) and a margin.
 */
const CLOSING_MS = 30_000;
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
  closing.delete(sessionKey);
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

/**
 * A live run below the session: an embedded run this process holds, or a
 * harness whose own state says it runs. Not a row's stored "running", which a
 * crash can leave behind for good.
 */
function hasLiveRunBelow(sessionKey: string): boolean {
  const live = new Set(listActiveEmbeddedRuns().flatMap((run) => (run.sessionKey ? [run.sessionKey] : [])));
  return listSessionsBelow({ sessionKey, maxDepth: MAX_SUBTREE_DEPTH }).nodes.some(
    (node) => live.has(node.key) || (node.kind === "acp" && node.state === "running"),
  );
}

/** What the session still has going after its run ended, read without touching any of it. */
async function pendingWorkOf(sessionKey: string, row: SessionEndRow): Promise<readonly PendingReason[]> {
  const now = Date.now();
  const wakes = await gatewaySessionWakes(sessionKey).catch(() => [] as string[]);
  return pendingReasons({
    runBelow: readSafely(() => hasLiveRunBelow(sessionKey), false),
    wakes: wakes.length,
    commands: readSafely(
      () =>
        listRunningSessions().filter((process) => !process.exited && process.sessionKey?.trim() === sessionKey).length,
      0,
    ),
    queuedInputs: readSafely(
      () =>
        countWaitingSessionInputsForSession(getPlayerOneDb(), sessionKey, { runStartedAt: row.startedAt ?? now, now }),
      0,
    ),
    lockWaits: readSafely(
      () => listActiveLockRows().filter((row) => row.sessionKey === sessionKey && row.state === "waiting").length,
      0,
    ),
  });
}

/** A `sessions_spawn` run, whose end its announce tells, or a coding harness, whose relay does. */
function hasItsOwnTelling(sessionKey: string, row: SessionEndRow): boolean {
  return Boolean(row.acp) || isAcpSessionKey(sessionKey) || getSubagentRunByChildSessionKey(sessionKey) !== null;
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
    releaseClaim: (key) => {
      told.delete(key);
    },
    write: writeLine,
    wake: async (notice: SessionEndNotice) => {
      try {
        // Loaded on the first wake: the queue's delivery brings the whole plugin
        // runtime, which every importer of the run lifecycle would load with it.
        const { deliverSystemSessionInput } = await import("../agents/session-input/system-delivery.runtime.js");
        await deliverSystemSessionInput({
          sessionKey: notice.leadKey,
          idempotencyKey: notice.idempotencyKey,
          input: {
            kind: "system",
            type: "session-end",
            text: notice.text,
            rollupKey: notice.rollupKey,
            modelContextLimit: 1,
            data: notice.data,
          },
        });
      } catch (error) {
        // The line still lands, though nothing wakes the manager for it.
        log().warn(
          { evt: SESSION_END_EVENTS.failed, lead: notice.leadKey, error: String(error) },
          "could not wake the manager; the line is written without a turn",
        );
        await writeLine(notice);
      }
    },
  };
}

async function writeLine(notice: SessionEndNotice): Promise<void> {
  const written = await appendSystemEntryInSessionLane({
    sessionKey: notice.leadKey,
    type: "session-end",
    text: notice.text,
    rollupKey: notice.rollupKey,
    modelContextLimit: 1,
    data: notice.data,
    idempotencyKey: notice.idempotencyKey,
  });
  if (!written.ok) {
    throw new Error(written.error ?? "the line was not written");
  }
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
export async function noticeRecoveryGaveUp(run: {
  sessionKey: string;
  runId: string;
  /** When the run was cut short, which the line dates the death from. */
  interruptedAt: number;
}): Promise<void> {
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
    at: run.interruptedAt,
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
