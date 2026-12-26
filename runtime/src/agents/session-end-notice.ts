import type { SessionEntry } from "../config/sessions/types.js";
import type { TurnCutWhy } from "../infra/agent-events.js";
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
 * comes next, and a close is the operator's own act. A session whose last
 * model call spent its whole output allowance on thinking, also after the run
 * continued it at a lower effort, wakes it whatever it said before: it stopped
 * mid-task, and nothing but its manager sends it on (#87). So does a run that
 * an overloaded provider ended before it answered the manager's own message:
 * whatever it reported before, the manager still waits for that answer.
 *
 * Who is told is the session's lead as its row says now (`leadKeyOf`), so a
 * session moved under another manager tells the new one. Nobody is told twice:
 * not a lead that did the stopping or is halted itself, not one already told
 * by a `sessions_spawn` announce or a coding harness's relay, and nobody about
 * a turn a person had in that chat, which is theirs. A turn end is not a work
 * end: while the session still has a timer, a run below, queued input, a
 * running command or a lock wait (`session-pending-work.ts`), nothing is said.
 *
 * A coding harness is told the same way when its run dies, and not when a turn
 * of it ends: a harness is idle between turns, and what it has to say it says
 * with `manager_respond`. A harness whose run ended without a resume (a crash,
 * a kill, an acpx error, a restart nothing resumed after) is told as `died`,
 * once; one a halt stopped, as `stopped`. A fifth outcome, `resumed`, is the
 * heartbeat's own (`gateway/harness-heartbeat.ts`): it found a harness that had
 * died without anyone knowing, or one past the reset it waited for, and sent it
 * on again. It wakes nobody; the line is the manager's news.
 *
 * One stop wakes the manager: a coding harness's task the operator cut short,
 * with Stop or by typing into its chat (`cut`, from the turn's end,
 * `commands/agent.ts`). The task the manager gave it will bring no answer, and
 * the harness keeps its session, so the manager has something to do about it
 * (Frank, 18 Nov: "it should cause a turn"). It interrupts as the harness's own
 * report of a finished task would have. A task another session cut short with
 * a message of its own is a line, as any stop by another is. Either is told to
 * the manager that gave that task only, never to one that cut it. A harness
 * moved to the Trash is told by its closed line alone, as any session is: it
 * takes no turn there, so there is nothing to send it on with.
 *
 * The journal's lifecycle event stays the record (`journal/lifecycle-events.ts`);
 * this is the telling. Pure decisions here; the gateway's reads and writes are
 * in `gateway/session-end-notices.ts`.
 */

export type SessionEndOutcome = "ended" | "stopped" | "died" | "closed" | "resumed" | "waiting";

/** Why the heartbeat resumed a harness: nothing was running for it, or the reset it waited for had come. */
export type SessionResumption = "orphan" | "reset";

/**
 * How a run died: it failed, it timed out, or a gateway restart cut it short
 * and recovery gave up. The last two are the heartbeat's, for a coding harness
 * it found cut off and did not send on: `not-resumed`, its resume started no
 * turn; `too-old`, it was cut off more than a day before it was found.
 */
export type SessionDeath =
  | "run-failed"
  | "timed-out"
  | "restart"
  | "not-resumed"
  | "too-old"
  /** Its last call spent the whole output allowance on thinking, also at a lower effort (#87). */
  | "output-spent-on-thinking";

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
    | "waiting"
    | "sessionId"
  >
>;

/**
 * Who started the run that ended: someone outside the tree speaking in that
 * chat (the operator, a contact, an app, another installation's agent), or
 * another session. Absent for a timer, a callback or a restart's resume.
 * `unanswered`: that session's message, which an overloaded provider kept the
 * run from answering.
 */
export type RunStarter = { outside: true } | { sessionKey: string; unanswered?: true };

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
  /** Concise failure detail (e.g. cooling account and reset time, or scrubbed model error) for `died` notices. */
  detail?: string;
  /** Earliest known account cooldown reset epoch ms when a cooling account contributed to a `died` failure. */
  cooldownUntil?: number;
  /** For `resumed`: why. `at` is then when it was orphaned, or when the reset it waited for came. */
  resumed?: SessionResumption;
  /** For `waiting`: epoch ms when the first cooling account resets. */
  waitingUntil?: number;
  /** For `stopped`: a harness's running task cut short by `stoppedBy`, by a stop or by a new message. */
  cut?: TurnCutWhy;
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
  | "lead-gone"
  | "lead-halted"
  | "work-pending"
  | "waiting-for-reset"
  | "in-the-trash"
  | "already-told";

export type SessionEndNotice = {
  leadKey: string;
  wake: boolean;
  text: string;
  idempotencyKey: string;
  /** One line per session in the lead's context: a newer one about it supersedes the older. */
  rollupKey: string;
  data: Record<string, unknown>;
  /** The wake joins the lead's running turn, past its queue, as a harness's report of its task would. */
  interrupt?: true;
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
  // A sibling's question answered, or cut short, is between the two of them.
  if (
    (facts.outcome === "ended" || facts.cut) &&
    starter &&
    "sessionKey" in starter &&
    starter.sessionKey !== leadKey
  ) {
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
  pending: readonly PendingReason[];
}): SessionEndDecision {
  const { facts, row, leadKey } = input;
  if (!input.leadRow) {
    return { tell: false, skip: "lead-gone" };
  }
  if (typeof input.leadRow.haltedAt === "number") {
    return { tell: false, skip: "lead-halted" };
  }
  if (outcomeWaitsOnWork(facts.outcome) && input.pending.length > 0) {
    return { tell: false, skip: "work-pending" };
  }
  // A harness cut off because every account it may use is resting has not
  // died: it waits for the reset, and the heartbeat sends it on then.
  if (facts.outcome === "died" && waitsForReset(row, facts.at)) {
    return { tell: false, skip: "waiting-for-reset" };
  }
  const reported = reportedInRun(row);
  const cut = facts.outcome === "stopped" ? facts.cut : undefined;
  // A task the operator cut short always wakes it: no answer is coming.
  const operatorCut = cut !== undefined && facts.stoppedBy === "operator";
  // So does a session that ran out of output on thinking: it stopped mid-task
  // whatever it said before, and only its manager can send it on (#87).
  const spentOnThinking = facts.outcome === "died" && facts.died === "output-spent-on-thinking";
  // And one that an overload kept from answering the manager's own message (`session-input/sender-notice.ts` tells any
  // other sender, and this one too, under the same key: whichever is first wakes it).
  const starter = facts.startedBy && "sessionKey" in facts.startedBy ? facts.startedBy : undefined;
  const leadUnanswered = facts.outcome === "died" && starter?.unanswered === true && starter.sessionKey === leadKey;
  return {
    tell: true,
    leadKey,
    // A death found more than a day late is a line, not a turn: the manager
    // has moved on, and a first beat may find many (`gateway/harness-heartbeat.ts`).
    wake:
      operatorCut ||
      spentOnThinking ||
      leadUnanswered ||
      (outcomeWaitsOnWork(facts.outcome) && !reported && facts.died !== "too-old"),
    ...(operatorCut ? { interrupt: true as const } : {}),
    text: buildSessionEndText({
      sessionKey: facts.sessionKey,
      label: row.label,
      outcome: facts.outcome,
      at: facts.at,
      ...(facts.stoppedBy ? { stopper: describeStopper(facts.stoppedBy, input.stopperLabel) } : {}),
      ...(facts.died ? { died: facts.died } : {}),
      ...(facts.detail ? { detail: facts.detail } : {}),
      ...(facts.resumed ? { resumed: facts.resumed } : {}),
      ...(facts.waitingUntil !== undefined ? { waitingUntil: facts.waitingUntil } : {}),
      ...(cut ? { cut } : {}),
      reported,
    }),
    idempotencyKey: sessionEndIdempotencyKey(facts),
    rollupKey: `session-end:${facts.sessionKey}`,
    data: {
      sessionKey: facts.sessionKey,
      outcome: facts.outcome,
      ...(facts.runId ? { runId: facts.runId } : {}),
      ...(facts.stoppedBy ? { stoppedBy: facts.stoppedBy } : {}),
      ...(facts.detail ? { error: facts.detail } : {}),
      ...(facts.cooldownUntil !== undefined ? { cooldownUntil: facts.cooldownUntil } : {}),
      ...(facts.resumed ? { resumed: facts.resumed } : {}),
      ...(facts.waitingUntil !== undefined ? { waitingUntil: facts.waitingUntil } : {}),
      ...(cut ? { cut } : {}),
      // Its turn may wait the overload out, as the notice it stands in for may (`waitsOutRouterRest`).
      ...(leadUnanswered ? { unanswered: true } : {}),
      reported,
    },
  };
}

/** Is the session's `waiting` or `acp.waiting` record one the reset has not yet ended at `at`? */
function waitsForReset(row: SessionEndRow, at: number): boolean {
  const sessionUntil = row.waiting?.until;
  if (typeof sessionUntil === "number" && sessionUntil > at) {
    return true;
  }
  const acpUntil = row.acp?.waiting?.until;
  return typeof acpUntil === "number" && acpUntil > at;
}

function describeStopper(stoppedBy: string, label: string | undefined): string {
  return stoppedBy === "operator" ? "the operator" : quoteSessionName(label?.trim() || stoppedBy);
}

const DEATHS: Record<SessionDeath, string> = {
  "run-failed": "its run failed",
  "timed-out": "its run timed out",
  restart: "a gateway restart cut its run short, and it could not be resumed",
  "not-resumed": "its run was cut off, and it could not be resumed",
  "too-old": "its run was cut off more than a day ago, which is too long ago to resume it",
  "output-spent-on-thinking":
    "its last model call spent its whole output allowance on thinking and wrote no reply and no tool call, after Arc had continued it once at a lower effort where the model offers one. It keeps its context, and a message from you sends it on at its own effort: send it a narrower step, or start a helper at a lower effort for the rest",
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
  /** Optional concise reason why the run failed (e.g. cooling account and reset time). */
  detail?: string;
  resumed?: SessionResumption;
  /** For `waiting`: epoch ms when the first cooling account resets. */
  waitingUntil?: number;
  /** For `stopped`: the task it was given was cut short, by a stop or by a new message. */
  cut?: TurnCutWhy;
  reported: boolean;
}): string {
  const at = Number.isFinite(params.at) ? new Date(params.at).toISOString() : "an unknown time";
  const label = params.label?.trim();
  const name = label ? `${quoteSessionName(label)} (${params.sessionKey})` : params.sessionKey;
  const resumed =
    params.resumed === "reset"
      ? `waited for an account limit to reset until ${at}. Arc sent it a continue turn, and it carries on from where it stopped.`
      : `was marked as running since ${at}, but nothing was running for it: its process had gone, by a crash, a kill or a restart. Arc resumed it once, and it carries on from where it stopped.`;
  const stopper = params.stopper ?? "someone";
  const stopped =
    params.cut === "stop"
      ? `was stopped by ${stopper} at ${at}, before it finished the task you gave it. It keeps its context, and a message from you sends it on; the stop was deliberate, so ask ${stopper} first unless you know the task is still wanted.`
      : params.cut === "new-message"
        ? `was sent a new message by ${stopper} at ${at}, which cut short the task you gave it, and it works on that message now. A message from you would cut that turn short in turn, so wait until it is idle, or ask ${stopper} first.`
        : `was stopped${params.stopper ? ` by ${params.stopper}` : ""} at ${at}.`;
  const waitingUntil =
    typeof params.waitingUntil === "number" && Number.isFinite(params.waitingUntil)
      ? new Date(params.waitingUntil).toISOString()
      : "an unknown time";
  const deathLine = DEATHS[params.died ?? "run-failed"];
  const failureDetail = params.detail?.trim();
  const what: Record<SessionEndOutcome, string> = {
    ended: `finished its run at ${at}, with nothing left running, queued or scheduled.`,
    stopped,
    died: failureDetail ? `died at ${at}: ${deathLine} (${failureDetail}).` : `died at ${at}: ${deathLine}.`,
    closed: `was closed at ${at}: it was moved to the Trash.`,
    resumed,
    waiting: `paused at ${at} because every account it may use is cooling down until ${waitingUntil}. It is waiting and will resume automatically at the reset.`,
  };
  const unreported =
    params.outcome !== "closed" && params.outcome !== "resumed" && params.outcome !== "waiting" && !params.reported
      ? " It sent you no message in that run."
      : "";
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
  /**
   * For a harness's task cut short (`cut`): wait before telling it. The chat's
   * Trash stops each chat with the operator's own Stop before it moves it
   * (`ui/src/lib/chat-trash.ts`), so a harness moved there mid-task first
   * reads as stopped by the operator; told at once, its manager would be woken
   * for a stop and then told it was closed.
   */
  settleCut?: () => Promise<void>;
  /** Was the session's chat moved to the Trash since a cut made at `cutAt`? Its closed line is then its news. */
  closedAfterCut?: (sessionKey: string, row: SessionEndRow, cutAt: number) => boolean;
};

export async function noticeSessionEnd(
  facts: SessionEndFacts,
  deps: SessionEndNoticeDeps,
): Promise<SessionEndDecision> {
  if (facts.cut) {
    await deps.settleCut?.();
  }
  const row = facts.row ?? deps.readRow(facts.sessionKey);
  const receiver = sessionEndReceiver(
    facts,
    row,
    row ? deps.toldElsewhere(facts.sessionKey, row, facts.outcome) : false,
  );
  if ("skip" in receiver || !row) {
    return { tell: false, skip: "skip" in receiver ? receiver.skip : "no-row" };
  }
  if (facts.cut && deps.closedAfterCut?.(facts.sessionKey, row, facts.at)) {
    return { tell: false, skip: "in-the-trash" };
  }
  const stopperLabel =
    facts.stoppedBy && facts.stoppedBy !== "operator" ? deps.readRow(facts.stoppedBy)?.label : undefined;
  const decision = decideSessionEndNotice({
    facts,
    row,
    leadKey: receiver.leadKey,
    leadRow: deps.readRow(receiver.leadKey),
    ...(stopperLabel ? { stopperLabel } : {}),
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
