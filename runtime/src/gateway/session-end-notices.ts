import { isHarnessSessionRow } from "../acp/runtime/session-meta.js";
import { listRunningSessions } from "../agents/bash-process-registry.js";
import { listActiveEmbeddedRuns } from "../agents/pi-embedded-runner/runs.js";
import {
  noticeSessionEnd,
  type SessionEndFacts,
  type SessionEndNotice,
  type SessionEndNoticeDeps,
  type SessionEndOutcome,
  type SessionEndRow,
  outcomeWaitsOnWork,
} from "../agents/session-end-notice.js";
import { countWaitingSessionInputsForSession } from "../agents/session-input/store.js";
import { pendingReasons, type PendingReason } from "../agents/session-pending-work.js";
import {
  managerToldSince,
  noteEndSettled,
  noteManagerTold,
  noteSessionClosed,
  sessionClosedSince,
} from "../agents/session-told.js";
import { getSubagentRunByChildSessionKey } from "../agents/subagent-registry.js";
import { writeLifecycleTaskEvent } from "../journal/lifecycle-events.js";
import { listActiveLockRows } from "../locks/store.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger } from "../logging/tagged-log.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { isTeamExcludedSessionKey, leadKeyOf } from "../sessions/session-lineage.js";
import { listSessionsBelow, MAX_SUBTREE_DEPTH } from "../sessions/session-subtree.js";
import { isChatGenerationTrashed } from "../trash/store.js";
import { gatewaySessionWakes } from "./session-run-stop.js";
import { loadSessionEntry } from "./session-utils.js";
import { appendSystemEntryInSessionLane } from "./system-entry.js";

/**
 * The gateway's side of a manager hearing that a session below it ended
 * (`agents/session-end-notice.ts`): the reads the decision needs, the two ways
 * the line is written, and the hooks that call it. Every hook is a
 * convenience: a failure is logged and never reaches the run, the halt, the
 * boot or the move to the Trash it came from.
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

/**
 * How long a harness's task cut short waits before its manager is told
 * (`SessionEndNoticeDeps.settleCut`). The Trash's own Stop comes a request or
 * two before its move for one chat, and one round of Stops through the tree
 * before it for a tree, so the move has landed well before this.
 */
export const CUT_SETTLE_MS = 10_000;

/**
 * How long before a cut's end a move to the Trash still makes it the Trash's:
 * the Stop came first, and a harness takes up to seven seconds to end after
 * it (acpx's cancel, then its process tree ended).
 */
const CUT_CLOSE_LEAD_MS = 30_000;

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
 * A live run below the session: an embedded run this process holds, a turn
 * waiting in a lane to start (`queued`, which this process holds too), or a
 * harness whose own state says it runs. Not a row's stored "running", which a
 * crash can leave behind for good.
 */
function hasLiveRunBelow(sessionKey: string): boolean {
  const live = new Set(listActiveEmbeddedRuns().flatMap((run) => (run.sessionKey ? [run.sessionKey] : [])));
  return listSessionsBelow({ sessionKey, maxDepth: MAX_SUBTREE_DEPTH }).nodes.some(
    (node) => live.has(node.key) || node.state === "queued" || (node.kind === "acp" && node.state === "running"),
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

/** A coding harness: an ACP chat, on whatever machine its CLI runs, by the one test (`isHarnessSessionRow`). */
export function isHarnessSession(sessionKey: string, row: SessionEndRow | undefined): boolean {
  return isHarnessSessionRow(sessionKey, row);
}

/** A `sessions_spawn` run, whose end its announce tells, or a coding harness, whose relay does. */
function hasItsOwnTelling(sessionKey: string, row: SessionEndRow): boolean {
  return isHarnessSession(sessionKey, row) || getSubagentRunByChildSessionKey(sessionKey) !== null;
}

/**
 * Is this outcome already told to the manager some other way? A `sessions_spawn`
 * run's announce tells its end or failure. A coding harness's turn ending is
 * the harness's own word (`manager_respond`, or the spawn's relay), and not
 * news: a harness is idle between turns. Its run dying is news, and is told
 * here, unless the relay already told this run's failure.
 */
function toldElsewhere(sessionKey: string, row: SessionEndRow, outcome: SessionEndOutcome): boolean {
  if (!outcomeWaitsOnWork(outcome)) {
    return false;
  }
  if (!isHarnessSession(sessionKey, row)) {
    return hasItsOwnTelling(sessionKey, row);
  }
  return (
    outcome === "ended" ||
    getSubagentRunByChildSessionKey(sessionKey) !== null ||
    managerToldSince(sessionKey, row.startedAt ?? 0)
  );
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

/**
 * Whether the runtime puts this session's runs on the journal's record
 * (`journal/lifecycle-events.ts`): a teammate's, and a coding harness's that
 * another session started (it has a lead). A harness's end is told its own way
 * (`hasItsOwnTelling`), which is no reason to leave its work off the record: a
 * harness that writes no journal entry of its own would leave its tree unlisted
 * where the journal is read (arc-live's picker; live check, 22 Nov 2026).
 * A chat the operator opened with a harness agent has no lead, and none.
 */
export function journalsItsRuns(sessionKey: string, row: SessionEndRow | undefined): boolean {
  return (
    isTeammateSession(sessionKey, row) ||
    Boolean(row && leadKeyOf(row) && !isTeamExcludedSessionKey(sessionKey) && isHarnessSession(sessionKey, row))
  );
}

export function gatewaySessionEndDeps(): SessionEndNoticeDeps {
  return {
    readRow: (sessionKey) => loadSessionEntry(sessionKey).entry ?? undefined,
    toldElsewhere,
    pendingWork: pendingWorkOf,
    claimOnce,
    releaseClaim: (key) => {
      told.delete(key);
    },
    write: writeLine,
    settleCut: () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, CUT_SETTLE_MS).unref?.();
      }),
    closedAfterCut: (sessionKey, row, cutAt) =>
      sessionClosedSince(sessionKey, cutAt - CUT_CLOSE_LEAD_MS) ||
      readSafely(() => Boolean(row.sessionId) && isChatGenerationTrashed(sessionKey, row.sessionId ?? ""), false),
    wake: async (notice: SessionEndNotice) => {
      try {
        // Loaded on the first wake: the queue's delivery brings the whole plugin
        // runtime, which every importer of the run lifecycle would load with it.
        const [{ deliverSystemSessionInput }, { sessionEndNoticeTurn }, { turnProvenanceStamp }] = await Promise.all([
          import("../agents/session-input/system-delivery.runtime.js"),
          import("../agents/turn-origin.js"),
          import("../sessions/message-origin.js"),
        ]);
        const childSessionKey = typeof notice.data.sessionKey === "string" ? notice.data.sessionKey.trim() : "";
        const childRunId = typeof notice.data.runId === "string" ? notice.data.runId.trim() : undefined;
        const stamp = childSessionKey
          ? turnProvenanceStamp(
              sessionEndNoticeTurn({
                childSessionKey,
                leadSessionKey: notice.leadKey,
                ...(childRunId ? { runId: childRunId } : {}),
              }),
            )
          : {};
        await deliverSystemSessionInput({
          sessionKey: notice.leadKey,
          idempotencyKey: notice.idempotencyKey,
          ...(notice.interrupt ? { steerMode: "interrupt" as const } : {}),
          input: {
            kind: "system",
            type: "session-end",
            ...stamp,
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
  // A harness's task cut short is settled as of its cut, not after the wait
  // before it is told: by then a newer message's turn may run, and its own
  // end must not read as settled.
  const cutAt = facts.cut ? Date.now() : undefined;
  try {
    const decision = await noticeSessionEnd(facts, deps);
    // A resume or cooldown wait is no end: the session carries on (now or at the
    // reset), and marking it here would read as its next real death already settled.
    const ended = facts.outcome !== "resumed" && facts.outcome !== "waiting";
    // Settled whether it told or skipped: the heartbeat finds what neither did
    // (`gateway/harness-heartbeat.ts`), and a write that threw lands in the catch.
    if (ended) {
      noteEndSettled(facts.sessionKey, cutAt);
    }
    if (decision.tell) {
      // Not for a cut: the cut turn has ended and cannot die, and the mark
      // would cover the failure of the turn that runs after it.
      if (ended && !facts.cut) {
        noteManagerTold(facts.sessionKey);
      }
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
    // A coding harness is idle between turns, so its turn's clean end is the end a session wait on it waits for;
    // any other session's run ending is not, and wakes nothing, as before.
    const waitOutcome =
      facts.outcome === "died" || facts.outcome === "closed"
        ? facts.outcome
        : facts.outcome === "ended" &&
            !facts.cut &&
            readSafely(() => isHarnessSession(facts.sessionKey, facts.row), false)
          ? facts.outcome
          : undefined;
    if (waitOutcome) {
      try {
        // Loaded lazily on an end: keeps journal wait wakes out of the static lifecycle import graph.
        const { wakeSessionEndWaiters } = await import("./wait-wakes.runtime.js");
        await wakeSessionEndWaiters({
          sessionKey: facts.sessionKey,
          outcome: waitOutcome,
          ...(facts.row?.label ? { label: facts.row.label } : {}),
          ...(facts.died ? { died: facts.died } : {}),
        });
      } catch (error) {
        log().warn(
          { evt: SESSION_END_EVENTS.failed, session: facts.sessionKey, outcome: facts.outcome, error: String(error) },
          "could not wake sessions waiting on an ended session",
        );
      }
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
  // Settled here, not when the line lands: the line may wait behind the lead's
  // own turn, and the heartbeat must not resume meanwhile what boot gave up
  // (`gateway/harness-heartbeat.ts`).
  noteEndSettled(sessionKey);
  await writeLifecycleTaskEvent({
    sessionKey,
    entry: row,
    event: { runId: run.runId, data: { phase: "error" } },
    teammate: journalsItsRuns(sessionKey, row),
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

/**
 * These chats are being moved to the Trash, a subtree at a time, so each
 * session's manager that stays outside it hears the session was closed. A
 * manager moved with it hears nothing: nobody will read it there. The rows are
 * read here, before the move frees their labels, so each line names the
 * session as its manager knew it (the dev host, 2026-11-17: it read
 * "se-w3~9e20741a").
 */
export function noticeSessionsClosed(sessionKeys: readonly string[]): Promise<void> {
  const moved = new Set(sessionKeys);
  const at = Date.now();
  // Before anything is awaited: a harness's turn the Trash's own Stop cut is
  // then the Trash's, not the operator's stop (`closedAfterCut`).
  for (const sessionKey of sessionKeys) {
    noteSessionClosed(sessionKey, at);
  }
  const snapshots = sessionKeys.map((sessionKey) => ({
    sessionKey,
    row: readSafely(() => loadSessionEntry(sessionKey).entry ?? undefined, undefined),
  }));
  const closed = snapshots.flatMap(({ sessionKey, row }) => {
    const lead = row ? leadKeyOf(row) : null;
    return row && lead && !moved.has(lead) ? [{ sessionKey, row }] : [];
  });
  const closedKeys = new Set(closed.map(({ sessionKey }) => sessionKey));
  const waitOnly = snapshots.filter(({ sessionKey }) => !closedKeys.has(sessionKey));
  return (async () => {
    for (const { sessionKey, row } of closed) {
      await noticeGatewaySessionEnd({ sessionKey, outcome: "closed", at, row });
    }
    // Sessions with no lead, or moved alongside their lead, still wake any outside session waiting on them.
    if (waitOnly.length > 0) {
      try {
        const { wakeSessionEndWaiters } = await import("./wait-wakes.runtime.js");
        for (const { sessionKey, row } of waitOnly) {
          await wakeSessionEndWaiters({
            sessionKey,
            outcome: "closed",
            ...(row?.label ? { label: row.label } : {}),
          });
        }
      } catch (error) {
        log().warn(
          { evt: SESSION_END_EVENTS.failed, outcome: "closed", error: String(error) },
          "could not wake sessions waiting on closed sessions",
        );
      }
    }
  })();
}
