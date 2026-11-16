import type { SessionEntry } from "../config/sessions/types.js";
import { isTeamExcludedSessionKey, leadKeyOf } from "../sessions/session-lineage.js";
import { quoteSessionName } from "./session-branch-halt.js";
import type { PendingReason } from "./session-pending-work.js";

/**
 * A manager hears when a session below it ends (arc: private-repo,
 * 1p/plans/arc/sections/05-recovery.md). Before, a session started with
 * `teammate` told its starter nothing when its work ended, it was stopped, it
 * died or it was closed, and a manager learned only when its own deadline
 * came round. Across thousands of hand-offs that habit alone is not enough.
 *
 * One line in the manager's chat, once per run, naming the session and which
 * of four it was: its work `ended`, it was `stopped`, it `died`, or it was
 * `closed`. The line wakes the manager only when the manager is still waiting
 * on it: the work ended or died, and the session sent it no message in that
 * run. A stop never wakes it, since whoever stopped the session decided what
 * comes next, and a close is the operator's own act.
 *
 * Who is told is the session's lead as its row says now (`leadKeyOf`), so a
 * session moved under another manager tells the new one. Nobody is told twice:
 * not a lead that did the stopping or is halted itself, not one already told
 * by a `sessions_spawn` announce or a coding harness's relay, and nobody about
 * a turn a person had in that chat, which is theirs. A turn end is not a work
 * end: while the session still has a timer, a run below, queued input, a
 * running command or a lock wait (`session-pending-work.ts`), nothing is said.
 *
 * The journal's lifecycle event stays the record (`journal/lifecycle-events.ts`);
 * this is the telling. Pure decisions here; the gateway's reads and writes are
 * in `gateway/session-end-notices.ts`.
 */

export type SessionEndOutcome = "ended" | "stopped" | "died" | "closed";

/** How a run died: it failed, it timed out, or a gateway restart cut it short and recovery gave up. */
export type SessionDeath = "run-failed" | "timed-out" | "restart";

/** What the notice reads of a session's row, and of its lead's. */
export type SessionEndRow = Partial<
  Pick<
    SessionEntry,
    | "reportsTo"
    | "spawnedBy"
    | "parentSessionKey"
    | "label"
    | "startedAt"
    | "lastReportedAt"
    | "haltedAt"
    | "acp"
    | "sessionId"
  >
>;

/**
 * Who started the run that ended: someone outside the tree speaking in that
 * chat (the operator, a contact, an app, another installation's agent), or
 * another session. Absent for a timer, a callback or a restart's resume.
 */
export type RunStarter = { outside: true } | { sessionKey: string };

export type SessionEndFacts = {
  sessionKey: string;
  outcome: SessionEndOutcome;
  at: number;
  /** The run that ended; absent for a close, or a halt of a session with no live run. */
  runId?: string;
  /** Who stopped it: "operator", or the stopping session's key. */
  stoppedBy?: string;
  /** Why it died, for its line. */
  died?: SessionDeath;
  startedBy?: RunStarter;
  /** The row as it was, when the caller has it already or it is gone by now (a close). */
  row?: SessionEndRow;
};

export type SessionEndSkip =
  | "no-row"
  | "no-lead"
  | "not-in-a-team"
  | "told-elsewhere"
  | "an-outside-turn"
  | "another-sessions-turn"
  | "lead-stopped-it"
  | "closing"
  | "lead-gone"
  | "lead-halted"
  | "work-pending"
  | "already-told";

export type SessionEndNotice = {
  leadKey: string;
  wake: boolean;
  text: string;
  idempotencyKey: string;
  /** One line per session in the lead's context: a newer one about it supersedes the older. */
  rollupKey: string;
  data: Record<string, unknown>;
};

export type SessionEndDecision = { tell: false; skip: SessionEndSkip } | ({ tell: true } & SessionEndNotice);

/** Who is told, from the session's row and the run's facts alone; or why nobody is. */
export function sessionEndReceiver(
  facts: SessionEndFacts,
  row: SessionEndRow | undefined,
  toldElsewhere: boolean,
): { leadKey: string } | { skip: SessionEndSkip } {
  if (!row) {
    return { skip: "no-row" };
  }
  const leadKey = leadKeyOf(row);
  if (!leadKey) {
    return { skip: "no-lead" };
  }
  // A scheduled, flow or API run has no lead, whatever its row says.
  if (isTeamExcludedSessionKey(facts.sessionKey)) {
    return { skip: "not-in-a-team" };
  }
  if (toldElsewhere) {
    return { skip: "told-elsewhere" };
  }
  const starter = facts.startedBy;
  // The operator's own turn in a worker's chat is theirs: the session tells its
  // manager what changed itself (1p/plans/arc/sections/02-the-tree.md).
  if (facts.outcome !== "closed" && starter && "outside" in starter) {
    return { skip: "an-outside-turn" };
  }
  // A sibling's question answered is between the two of them.
  if (facts.outcome === "ended" && starter && "sessionKey" in starter && starter.sessionKey !== leadKey) {
    return { skip: "another-sessions-turn" };
  }
  if (facts.stoppedBy === leadKey) {
    return { skip: "lead-stopped-it" };
  }
  return { leadKey };
}

/** Only an end or a death waits for the work to be over; a stop or a close ends it. */
export function outcomeWaitsOnWork(outcome: SessionEndOutcome): boolean {
  return outcome === "ended" || outcome === "died";
}

/** Did the session message its lead during the run that ended (`lastReportedAt`, `team-chat/runtime-thread.ts`)? */
export function reportedInRun(row: SessionEndRow): boolean {
  return typeof row.lastReportedAt === "number" && row.lastReportedAt >= (row.startedAt ?? 0);
}

/** Once per session and run: the lead's queue, its transcript and the gateway's memory all key on it. */
export function sessionEndIdempotencyKey(facts: Pick<SessionEndFacts, "sessionKey" | "runId" | "outcome" | "at">) {
  return `session-end:${facts.sessionKey}:${facts.runId ?? `${facts.outcome}:${facts.at}`}`;
}

export function decideSessionEndNotice(input: {
  facts: SessionEndFacts;
  row: SessionEndRow;
  leadKey: string;
  leadRow: SessionEndRow | undefined;
  /** The stopper's label, when a session stopped it and has one. */
  stopperLabel?: string;
  closing: boolean;
  pending: readonly PendingReason[];
}): SessionEndDecision {
  const { facts, row, leadKey } = input;
  // A run that ends because its session is being closed is told as the close.
  if (facts.outcome !== "closed" && input.closing) {
    return { tell: false, skip: "closing" };
  }
  if (!input.leadRow) {
    return { tell: false, skip: "lead-gone" };
  }
  if (typeof input.leadRow.haltedAt === "number") {
    return { tell: false, skip: "lead-halted" };
  }
  if (outcomeWaitsOnWork(facts.outcome) && input.pending.length > 0) {
    return { tell: false, skip: "work-pending" };
  }
  const reported = reportedInRun(row);
  return {
    tell: true,
    leadKey,
    wake: outcomeWaitsOnWork(facts.outcome) && !reported,
    text: buildSessionEndText({
      sessionKey: facts.sessionKey,
      label: row.label,
      outcome: facts.outcome,
      at: facts.at,
      ...(facts.stoppedBy ? { stopper: describeStopper(facts.stoppedBy, input.stopperLabel) } : {}),
      ...(facts.died ? { died: facts.died } : {}),
      reported,
    }),
    idempotencyKey: sessionEndIdempotencyKey(facts),
    rollupKey: `session-end:${facts.sessionKey}`,
    data: {
      sessionKey: facts.sessionKey,
      outcome: facts.outcome,
      ...(facts.runId ? { runId: facts.runId } : {}),
      ...(facts.stoppedBy ? { stoppedBy: facts.stoppedBy } : {}),
      reported,
    },
  };
}

function describeStopper(stoppedBy: string, label: string | undefined): string {
  return stoppedBy === "operator" ? "the operator" : quoteSessionName(label?.trim() || stoppedBy);
}

const DEATHS: Record<SessionDeath, string> = {
  "run-failed": "its run failed",
  "timed-out": "its run timed out",
  restart: "a gateway restart cut its run short, and it could not be resumed",
};

/**
 * The line. A label is chosen by a model, so it is quoted as the halt notice
 * quotes it; the key beside it is the runtime's own, for the manager to act on.
 */
export function buildSessionEndText(params: {
  sessionKey: string;
  label?: string;
  outcome: SessionEndOutcome;
  at: number;
  /** Already described: "the operator", or a quoted name. */
  stopper?: string;
  died?: SessionDeath;
  reported: boolean;
}): string {
  const at = Number.isFinite(params.at) ? new Date(params.at).toISOString() : "an unknown time";
  const label = params.label?.trim();
  const name = label ? `${quoteSessionName(label)} (${params.sessionKey})` : params.sessionKey;
  const what: Record<SessionEndOutcome, string> = {
    ended: `finished its run at ${at}, with nothing left running, queued or scheduled.`,
    stopped: `was stopped${params.stopper ? ` by ${params.stopper}` : ""} at ${at}.`,
    died: `died at ${at}: ${DEATHS[params.died ?? "run-failed"]}.`,
    closed: `was closed at ${at}: it was moved to the Trash.`,
  };
  const unreported = params.outcome !== "closed" && !params.reported ? " It sent you no message in that run." : "";
  return `The session ${name}, below you, ${what[params.outcome]}${unreported}`;
}

export type SessionEndNoticeDeps = {
  readRow: (sessionKey: string) => SessionEndRow | undefined;
  /**
   * A `sessions_spawn` run's announce, or a coding harness's relay, already
   * tells the lead of this outcome. Both tell an end or a failure; neither
   * tells a stop by anyone but the lead, nor a close.
   */
  toldElsewhere: (sessionKey: string, row: SessionEndRow, outcome: SessionEndOutcome) => boolean;
  /** The session is being closed, and this is the end of the run the close stopped. */
  isClosing: (sessionKey: string) => boolean;
  /** What it still has going after the run that started at `row.startedAt` ended. */
  pendingWork: (sessionKey: string, row: SessionEndRow) => Promise<readonly PendingReason[]>;
  /** False when this key was told already in this process; marks it told otherwise. */
  claimOnce: (idempotencyKey: string) => boolean;
  /** Undo a claim whose line could not be written, so a later end can be told. */
  releaseClaim: (idempotencyKey: string) => void;
  /** Write the line into the lead's chat without starting a turn. */
  write: (notice: SessionEndNotice) => Promise<void>;
  /** Deliver the line as the lead's input: a turn when it is idle, a line in the turn it is in. */
  wake: (notice: SessionEndNotice) => Promise<void>;
};

export async function noticeSessionEnd(
  facts: SessionEndFacts,
  deps: SessionEndNoticeDeps,
): Promise<SessionEndDecision> {
  const row = facts.row ?? deps.readRow(facts.sessionKey);
  const receiver = sessionEndReceiver(
    facts,
    row,
    row ? deps.toldElsewhere(facts.sessionKey, row, facts.outcome) : false,
  );
  if ("skip" in receiver || !row) {
    return { tell: false, skip: "skip" in receiver ? receiver.skip : "no-row" };
  }
  const stopperLabel =
    facts.stoppedBy && facts.stoppedBy !== "operator" ? deps.readRow(facts.stoppedBy)?.label : undefined;
  const decision = decideSessionEndNotice({
    facts,
    row,
    leadKey: receiver.leadKey,
    leadRow: deps.readRow(receiver.leadKey),
    ...(stopperLabel ? { stopperLabel } : {}),
    closing: facts.outcome !== "closed" && deps.isClosing(facts.sessionKey),
    pending: outcomeWaitsOnWork(facts.outcome) ? await deps.pendingWork(facts.sessionKey, row) : [],
  });
  if (!decision.tell) {
    return decision;
  }
  if (!deps.claimOnce(decision.idempotencyKey)) {
    return { tell: false, skip: "already-told" };
  }
  try {
    await (decision.wake ? deps.wake(decision) : deps.write(decision));
  } catch (error) {
    deps.releaseClaim(decision.idempotencyKey);
    throw error;
  }
  return decision;
}
