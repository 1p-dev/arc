import type { JournalWait } from "../journal/fields.js";
import type { OpenWait, OpenWaitMark } from "../journal/open-waits.js";
import { quoteSessionName } from "./session-branch-halt.js";
import type { DeliverSessionInputParams } from "./session-input/types.js";
import type { PendingReason } from "./session-pending-work.js";

/**
 * A wait nothing will wake, told when a run ends (the plan repo
 * open-work-surfaces plan, S2). Overnight on 1 Dec
 * 2026 a coding harness wrote "waiting: standing by for mai's first aimed
 * report" and ended its turn; the report landed an hour later and nothing told
 * it, and a lead waited 45 minutes on a gate in the same way, until the
 * operator's chat asked. A harness's turn end tells its manager nothing
 * (`session-end-notice.ts`: it is idle between turns), and a teammate's end
 * says only that it ended.
 *
 * So when a run ends with nothing else going for the session (no timer, run
 * below, command, queued input or lock wait: `session-pending-work.ts`), its
 * open waits (`journal/open-waits.ts`) are each read: one that names nothing
 * (`waitsOn`), or names what has ended or passed, will wake nobody. Those are
 * put back to the session itself, once, in one turn listing them all: name
 * what you wait on, or close the task. If a later run of the session ends with
 * one of them still open and still stale, its manager is told, once, with the
 * session's list: the session was asked and did not settle it. Both are once
 * per task, not per entry: a session that answers with another entry that
 * still names nothing goes up, not round again. A named entry is quiet while
 * what it names is open and its one wake (`wait-ended:<entryId>`) is unused.
 * Leads handle their own business, so
 * the operator's chat hears only of a lead that did not (Frank, 1 Dec 2026).
 *
 * Pure decisions and words here; the reads and the turns are in
 * `gateway/open-wait-check.ts`.
 */

/** Why a wait will wake nobody. */
export type StaleWhy =
  /** It names nothing. */
  | "unnamed"
  /** What it names has ended: the task ended, the run reported back, the question was settled, the session is gone. */
  | "ended"
  /** Its time has passed. */
  | "passed"
  /** Its one wake has been used, and the task still waits on the same entry. */
  | "woken"
  /** It names what is not there: no such task, endpoint, question, session, or a lock it neither holds nor waits for. */
  | "missing"
  /** A report wait older than `REPORT_WAIT_MS`: the report may never come. */
  | "stale";

export type WaitLiveness = { alive: true } | { alive: false; why: StaleWhy };

export type CheckedWait = OpenWait & { liveness: WaitLiveness };

/** How long a wait for a report stays a wait: a recorder may never write again. */
export const REPORT_WAIT_MS = 24 * 60 * 60_000;
/** Waits older than this are left alone (lead, 1 Dec 2026): history, not work waiting. */
export const OPEN_WAIT_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/** The most waits one turn lists. */
export const OPEN_WAIT_LIMIT = 20;
/** The most open waits read per run end, live ones included, so live waits cannot hide stale ones behind the limit. */
export const OPEN_WAIT_SCAN = 100;

export type OpenWaitDecision = {
  /** Turned back to the session now: stale, and its task never turned back before. */
  tell: CheckedWait[];
  /** Told to its manager now: stale, told before this run started, and the manager not told yet. */
  escalate: CheckedWait[];
};

export function decideOpenWaitCheck(input: {
  waits: readonly CheckedWait[];
  marks: ReadonlyMap<number, OpenWaitMark>;
  pending: readonly PendingReason[];
  /** When the run that ended started; unknown, nothing goes up. */
  runStartedAt: number | undefined;
  hasManager: boolean;
}): OpenWaitDecision {
  if (input.pending.length > 0) {
    return { tell: [], escalate: [] };
  }
  const stale = input.waits.filter((wait) => !wait.liveness.alive);
  // Marks are per task (`journal/open-waits.ts`): a new unnamed entry for a task already turned back is not told again.
  const tell = stale.filter((wait) => !input.marks.has(wait.entryId)).slice(0, OPEN_WAIT_LIMIT);
  const startedAt = input.runStartedAt;
  const escalate =
    input.hasManager && startedAt !== undefined
      ? stale
          .filter((wait) => {
            const mark = input.marks.get(wait.entryId);
            // Told before this run began: the run was its chance to settle it. A tell that queued behind a run still
            // going when it was given has not been read yet.
            return mark !== undefined && mark.escalatedAt === null && mark.toldAt < startedAt;
          })
          .slice(0, OPEN_WAIT_LIMIT)
      : [];
  return { tell, escalate };
}

/** Metadata carried by a runtime `open-wait` notice (run-end or 4h stale-wait), or null for any other input. */
export type OpenWaitNoticeMeta = {
  entryIds: number[];
  staleWait: boolean;
  to: "self" | "manager" | "lead" | "operator" | null;
  sourceSessionKey: string | null;
};

/** Extracts journal entry IDs and routing metadata from a queued `open-wait` system input, or null if absent. */
export function openWaitNoticeMeta(input: DeliverSessionInputParams["input"]): OpenWaitNoticeMeta | null {
  if (input.kind !== "system" || input.type !== "open-wait") {
    return null;
  }
  const rawIds = input.data?.entryIds;
  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    return null;
  }
  const entryIds: number[] = [];
  const seen = new Set<number>();
  for (const id of rawIds) {
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
      return null;
    }
    if (!seen.has(id)) {
      seen.add(id);
      entryIds.push(id);
    }
  }
  const rawTo = input.data?.to;
  const to = rawTo === "self" || rawTo === "manager" || rawTo === "lead" || rawTo === "operator" ? rawTo : null;
  const rawSession = input.data?.sessionKey;
  const sourceSessionKey = typeof rawSession === "string" && rawSession.trim() ? rawSession.trim() : null;
  return {
    entryIds,
    staleWait: input.data?.staleWait === true,
    to,
    sourceSessionKey,
  };
}

/** Pure. A wait that needs no other store read: one naming nothing, a time, or a report. Null for the rest. */
export function localLiveness(wait: Pick<OpenWait, "at" | "waitsOn">, nowMs: number): WaitLiveness | null {
  if (!wait.waitsOn) {
    return { alive: false, why: "unnamed" };
  }
  if (wait.waitsOn.kind === "time") {
    const atMs = Date.parse(wait.waitsOn.ref);
    return Number.isFinite(atMs) && atMs > nowMs ? { alive: true } : { alive: false, why: "passed" };
  }
  if (wait.waitsOn.kind === "report") {
    return nowMs - wait.at < REPORT_WAIT_MS ? { alive: true } : { alive: false, why: "stale" };
  }
  return null;
}

const MAX_LINE = 160;

function shortLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > MAX_LINE ? `${line.slice(0, MAX_LINE - 1)}…` : line;
}

function describeWait(wait: JournalWait): string {
  return `${wait.kind} ${JSON.stringify(wait.ref)}`;
}

const STALE_WORDS: Record<StaleWhy, (wait: JournalWait | null) => string> = {
  unnamed: () => "it names nothing that will wake you",
  ended: (wait) => `what it waits on (${wait ? describeWait(wait) : "?"}) has ended`,
  passed: (wait) => `the time it waits for (${wait?.ref ?? "?"}) has passed`,
  woken: (wait) => `the one wake for what it waits on (${wait ? describeWait(wait) : "?"}) has been used`,
  missing: (wait) => `what it waits on (${wait ? describeWait(wait) : "?"}) is not there`,
  stale: (wait) => `the report it waits for (${wait?.ref ?? "?"}) has not come in a day`,
};

/** One line per wait: its task, status, when, its words, and why nothing will wake it. Model text is quoted. */
function waitLines(waits: readonly CheckedWait[]): string {
  return waits
    .map((wait) => {
      const why = wait.liveness.alive ? "" : `: ${STALE_WORDS[wait.liveness.why](wait.waitsOn)}`;
      const said = JSON.stringify(shortLine(wait.headline ?? wait.note));
      return `- task ${JSON.stringify(wait.taskId)}, ${wait.status} since ${new Date(wait.at).toISOString()}, ${said}${why}.`;
    })
    .join("\n");
}

/** The turn to the session itself. */
export function buildOpenWaitText(waits: readonly CheckedWait[]): string {
  return [
    `Your run has ended, and your journal shows ${waits.length === 1 ? "a task" : `${waits.length} tasks`} waiting that nothing will wake you for:`,
    waitLines(waits),
    "For each, write a new journal entry for that task: still waiting, with waitsOn naming what will wake you (a session, a review, another session's task, a run_notice endpoint, an operator question, a lock, a time or a report); or completed, stopped or failed if it is over. If you can do the work now, do it. This notice comes from the runtime, not from a person, and comes once per task: if the task is still open and unnamed after your next run, your manager is told.",
  ].join("\n");
}

/** The line to the session's manager, after the session was asked once and settled none of these. */
export function buildOpenWaitEscalationText(params: {
  sessionKey: string;
  label?: string;
  toldAt: number;
  waits: readonly CheckedWait[];
}): string {
  const label = params.label?.trim();
  const name = label ? `${quoteSessionName(label)} (${params.sessionKey})` : params.sessionKey;
  return [
    `The session ${name}, below you, has open work that nothing will wake it for. Arc asked it at ${new Date(params.toldAt).toISOString()} to name what it waits on or close each task, and its next run ended with these still open:`,
    waitLines(params.waits),
    "Nudge it with exactly what is open, or record why it may wait. You are told once per task; this notice comes from the runtime, not from a person.",
  ].join("\n");
}
