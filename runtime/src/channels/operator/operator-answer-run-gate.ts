import { type InputProvenance, readFlowInputSource } from "../../sessions/input-provenance.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

export type OperatorAnswerRunStartFacts = {
  sessionId?: string; // Turns can share it as their run id, so a start under it is judged afresh.
  trigger?: string;
  inputProvenance?: InputProvenance;
  inputSystemEntry?: unknown;
  inputSystemEntries?: readonly unknown[];
  telephonyTurn?: boolean;
  primaryOperatorTurn?: boolean;
  operatorTypedText?: string;
};

const GATE_KEY = Symbol.for("player-one.operatorAnswerRunGate");
const runGate = resolveGlobalSingleton(GATE_KEY, () => new Map<string, "blocked" | "lifted">());
/** Runs a message the operator typed was queued into, read or not (`hasOperatorJoinedRun`). */
const joinedRuns = resolveGlobalSingleton(Symbol.for("player-one.operatorJoinedRuns"), () => new Set<string>());
/** Runs that a notice of the runtime's own started (`WORK_NOTICE_TYPES`). */
const noticeStartedRuns = resolveGlobalSingleton(Symbol.for("player-one.noticeStartedRuns"), () => new Set<string>());
/**
 * The runtime's notices about the session's own work. Not one that carries the operator's answer or press
 * (`operator-request`, `permission-request`), or goes on with a turn that may be theirs (`gateway-restart`,
 * `share-wake`): a turn one of those starts counts as the operator's.
 */
const WORK_NOTICE_TYPES = new Set([
  "timer-callback",
  "session-end",
  "exec-event",
  "wait-ended",
  "open-wait",
  "run-result",
  "job-completion",
]);
/** Lock notices written by the runtime alone; `broken` carries the operator's break reason (`locks/notice.ts`). */
const NON_OPERATOR_LOCK_EVENTS = new Set(["granted", "expired", "wait-expired", "passed-over"]);
const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v));
const hasText = (v: unknown): boolean => typeof v === "string" && v.trim().length > 0;

function isWorkNoticeEntry(entry: unknown): boolean {
  if (!isRec(entry)) {
    return false;
  }
  if (WORK_NOTICE_TYPES.has(String(entry.type))) {
    return true;
  }
  const d = isRec(entry.data) ? entry.data : undefined;
  return entry.type === "lock" && d?.source === "lock" && NON_OPERATOR_LOCK_EVENTS.has(String(d.event));
}

export function isOperatorWordsEntry(entry: unknown, p?: InputProvenance, telephonyTurn?: boolean): boolean {
  if (!isRec(entry)) {
    return false;
  }
  const d = isRec(entry.data) ? entry.data : undefined;
  const op = p === undefined || p.origin === "operator";
  if (entry.type === "voice-request") {
    const validOrigin = !telephonyTurn && p?.kind === "internal_system" && p.origin === "operator";
    return validOrigin && hasText(d?.callId) && hasText(d?.instanceId);
  }
  return entry.type === "audio-transcript-ready"
    ? d?.source === "audio-transcript" && (op || (p.kind === "external_user" && p.origin === undefined))
    : entry.type === "operator-request" && d?.source === "operator-request" && d?.event === "reply" && op;
}

export function isNonOperatorStartedRun(f: OperatorAnswerRunStartFacts): boolean {
  const p = f.inputProvenance;
  const k = p?.kind;
  const nonUser = (f.trigger !== undefined && f.trigger !== "user") || k === "inter_session" || k === "remote_peer";
  if (nonUser || readFlowInputSource(p)) {
    return true;
  }
  const entries = [f.inputSystemEntry, ...(f.inputSystemEntries ?? [])].filter((e) => e !== undefined);
  return entries.length > 0
    ? !entries.every((e) => isOperatorWordsEntry(e, p, f.telephonyTurn))
    : k === "internal_system";
}

function setRunGate(runId: string | undefined, state: "blocked" | "lifted"): void {
  const id = runId?.trim();
  if (id) {
    runGate.delete(id);
    runGate.set(id, state);
    if (runGate.size > 2_048) {
      runGate.delete(runGate.keys().next().value ?? "");
    }
  }
}

/** A message the operator typed is on this run's queue. It counts from here: a wait until it is read leaves a gap. */
export function noteOperatorJoinedRun(runId: string | undefined): void {
  const id = runId?.trim();
  if (id) {
    joinedRuns.delete(id);
    joinedRuns.add(id);
    if (joinedRuns.size > 2_048) {
      joinedRuns.delete(joinedRuns.values().next().value ?? "");
    }
  }
}

/**
 * Whether the operator has joined this run since it started. Kept by run id, so it holds over a model fallback, and it
 * stays when the message is taken back or lost: the run then only keeps refusing teammates' messages. A lifted gate
 * says so too.
 */
export function hasOperatorJoinedRun(runId: string | undefined): boolean {
  const id = runId?.trim() ?? "";
  return joinedRuns.has(id) || runGate.get(id) === "lifted";
}

/** Whether only the runtime's own notices about the session's work started this run, and no word of the operator's. */
export const isNoticeStartedRun = (runId?: string) => noticeStartedRuns.has(runId?.trim() ?? "");

function recordNoticeStart(runId: string, f: OperatorAnswerRunStartFacts): void {
  noticeStartedRuns.delete(runId);
  const entries = [f.inputSystemEntry, ...(f.inputSystemEntries ?? [])].filter((entry) => entry !== undefined);
  const notices = entries.length > 0 && entries.every(isWorkNoticeEntry);
  const systemOnlyProvenance =
    f.inputProvenance === undefined ||
    (f.inputProvenance.kind === "internal_system" && !readFlowInputSource(f.inputProvenance));
  const userMessageStarted = f.primaryOperatorTurn === true || hasText(f.operatorTypedText);
  if (
    runId &&
    notices &&
    !f.telephonyTurn &&
    !userMessageStarted &&
    systemOnlyProvenance &&
    isNonOperatorStartedRun(f)
  ) {
    noticeStartedRuns.add(runId);
    if (noticeStartedRuns.size > 2_048) {
      noticeStartedRuns.delete(noticeStartedRuns.values().next().value ?? "");
    }
  }
}

export function recordOperatorAnswerRunStart(runId: string, f: OperatorAnswerRunStartFacts): void {
  recordNoticeStart(runId.trim(), f);
  if (runId.trim() === f.sessionId?.trim()) {
    joinedRuns.delete(runId.trim());
    runGate.delete(wordKey(runId));
  }
  if ((runId.trim() === f.sessionId?.trim() || runGate.get(runId.trim()) !== "lifted") && isNonOperatorStartedRun(f)) {
    setRunGate(runId, "blocked");
  }
}

/** A run's second record: the operator's word reached it in a way that changes nothing for `operator_answer`. */
const wordKey = (id?: string) => `word:${id?.trim() ?? ""}`;
export const noteOperatorWordInRun = (id: string) => setRunGate(wordKey(id), "lifted");

/** The operator's own answer to a question card. One given by anybody else carries another origin. */
export const isOperatorCardAnswer = (entry: { type: string; data?: Record<string, unknown> }, origin?: string) =>
  entry.type === "operator-request" && entry.data?.event === "answered" && origin === "operator";

export const allowOperatorAnswerForRun = (id?: string) => setRunGate(id, "lifted");
export const blockOperatorAnswerForRun = (id?: string) => setRunGate(id, "blocked");
export function clearOperatorAnswerRunGate(id?: string): void {
  runGate.delete(id?.trim() ?? "");
  runGate.delete(wordKey(id));
  joinedRuns.delete(id?.trim() ?? "");
  noticeStartedRuns.delete(id?.trim() ?? "");
}
export const isOperatorAnswerBlockedForRun = (id?: string) => runGate.get(id?.trim() ?? "") === "blocked";
/** Whether the running turn has read the operator's own message, or their answer to a question card. */
export const operatorJoinedRun = (id?: string) =>
  runGate.get(id?.trim() ?? "") === "lifted" || runGate.has(wordKey(id));
export function resetOperatorAnswerRunGateForTests(): void {
  runGate.clear();
  joinedRuns.clear();
  noticeStartedRuns.clear();
}
