/**
 * The line the chat shows when a response was interrupted.
 *
 * The runtime writes the notice's text for the model. With the row it writes a
 * typed marker (runtime/src/agents/abort-notice.ts): why the response stopped
 * and, when that was recorded, the time. The line is composed here from the
 * marker, so an instruction meant for the model never reaches the person.
 *
 * The reasons, the two field names and the rollup key cross the wire, so they
 * are a copy of the runtime's, pinned by
 * runtime/src/agents/abort-notice.ui-parity.test.ts. That test loads this file
 * from the runtime's package, so it imports nothing.
 */

const HEADLINE = "Response interrupted";

/** The marker's reason when a restart of the runtime cut the turn short. */
const GATEWAY_RESTART_REASON = "gateway_restart";

/** The marker's reason when the operator pressed Stop. */
const USER_STOP_REASON = "user_stop";

/** What follows "Response interrupted: ", by the marker's reason. */
const REASON_CLAUSES: Record<string, string> = {
  [USER_STOP_REASON]: "you stopped it",
  stop_command: "stopped by command",
  manager_stop: "stopped by the session that manages it",
  superseded: "replaced by a newer message",
  request_timeout: "it timed out",
  candidate_timeout: "a fallback model timed out",
  sessions_yield: "paused to handle another task",
  compaction_timeout: "timed out while compacting the conversation",
  connection_lost: "the connection dropped",
  disk_safeguard: "stopped by the low-disk safeguard",
  engram_safety: "stopped by the Engram safety circuit",
  voice_call_ended: "the voice call ended before it was ready",
  [GATEWAY_RESTART_REASON]: "the runtime restarted before a reply",
  run_ended: "the run ended before a reply",
};

/**
 * The reasons whose row is written when the next run starts, not when the
 * response was cut off. Without a recorded time, such a row's own time is when
 * the interruption was noticed.
 */
const WRITTEN_AT_THE_NEXT_RUN = new Set([GATEWAY_RESTART_REASON, "run_ended"]);

/** The key on a row written before the marker existed: all that names it. */
const INTERRUPTED_TURN_ROLLUP_KEY = "interrupted-turn";

/** An abort notice as text, for a row that reaches the chat without its marker. */
export const ABORT_NOTICE_RE = /\[Response interrupted[^\]]*\]/;

const WHOLE_ABORT_NOTICE_RE = new RegExp(`^\\s*${ABORT_NOTICE_RE.source}\\s*$`);

/** Whether a row's whole text is one abort notice: a row that is the notice, not a reply that quotes one. */
export function isAbortNoticeText(text: string): boolean {
  return WHOLE_ABORT_NOTICE_RE.test(text);
}

/**
 * Whether an entry is the abort notice a restart leaves: the closer the next
 * run writes for a turn the restart cut short. It tells the same event as a
 * restart notice, from the abort side. An abort for any other reason, such as
 * the operator's own stop, is a different fact.
 */
export function isGatewayRestartAbort(system: {
  type: string;
  data?: Record<string, unknown>;
}): boolean {
  return system.type === "abort" && system.data?.reason === GATEWAY_RESTART_REASON;
}

export type AbortNotice = {
  /** "Response interrupted: you stopped it". */
  line: string;
  /** The time to show, when one is known. */
  at?: Date;
  /** `at` is when the interruption was noticed; when it happened was not recorded. */
  noticed: boolean;
};

/**
 * A row an older build stored has no marker, so its bracketed text is all there
 * is. One short sentence is a reason and is shown; anything longer is prose
 * written for the model and is left out.
 */
function clauseFromText(text: string): string | undefined {
  const match = text.match(/\[Response interrupted(\s+by user)?(?::\s*([^\]]+))?\]/);
  if (!match) return undefined;
  if (match[1]) return REASON_CLAUSES[USER_STOP_REASON];
  const reason = match[2]?.trim().replace(/\.$/, "");
  if (!reason || /[.!?]\s/.test(reason)) return undefined;
  return reason.charAt(0).toLowerCase() + reason.slice(1);
}

/**
 * Whether an entry is the notice of the operator's own Stop, the one drawn as "you stopped it". A row stored before
 * the marker carried a reason says so in its text alone.
 */
export function isOperatorStop(
  system: { type: string; data?: Record<string, unknown> },
  text: string,
): boolean {
  if (system.type !== "abort") return false;
  const reason = system.data?.reason;
  if (typeof reason === "string") return reason === USER_STOP_REASON;
  return clauseFromText(text) === REASON_CLAUSES[USER_STOP_REASON];
}

function validDate(ms: unknown): Date | undefined {
  if (typeof ms !== "number") return undefined;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

export function readAbortNotice(row: {
  /** The row's system-entry marker; absent for a row that is only text. */
  system?: { rollupKey?: string; data?: Record<string, unknown> };
  text: string;
  /** When the row was written. */
  createdAt?: Date;
}): AbortNotice {
  const data = row.system?.data;
  const reason =
    typeof data?.reason === "string"
      ? data.reason
      : row.system?.rollupKey === INTERRUPTED_TURN_ROLLUP_KEY
        ? "run_ended"
        : undefined;
  // A reason this build has no words for says nothing, never the raw slug.
  const clause = reason === undefined ? clauseFromText(row.text) : REASON_CLAUSES[reason];
  const line = clause ? `${HEADLINE}: ${clause}` : HEADLINE;
  const interruptedAt = validDate(data?.interruptedAt);
  if (interruptedAt) {
    return { line, at: interruptedAt, noticed: false };
  }
  if (!row.createdAt) {
    return { line, noticed: false };
  }
  return { line, at: row.createdAt, noticed: reason !== undefined && WRITTEN_AT_THE_NEXT_RUN.has(reason) };
}
