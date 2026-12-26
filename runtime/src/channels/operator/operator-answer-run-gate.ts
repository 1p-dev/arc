import { type InputProvenance, readFlowInputSource } from "../../sessions/input-provenance.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

export type OperatorAnswerRunStartFacts = {
  sessionId?: string; // Turns can share it as their run id, so a start under it is judged afresh.
  trigger?: string;
  inputProvenance?: InputProvenance;
  inputSystemEntry?: unknown;
  inputSystemEntries?: readonly unknown[];
  telephonyTurn?: boolean;
};

const GATE_KEY = Symbol.for("player-one.operatorAnswerRunGate");
const runGate = resolveGlobalSingleton(GATE_KEY, () => new Map<string, "blocked" | "lifted">());
/** Runs a message the operator typed was queued into, read or not (`hasOperatorJoinedRun`). */
const joinedRuns = resolveGlobalSingleton(Symbol.for("player-one.operatorJoinedRuns"), () => new Set<string>());
const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v));
const hasText = (v: unknown): boolean => typeof v === "string" && v.trim().length > 0;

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

export function recordOperatorAnswerRunStart(runId: string, f: OperatorAnswerRunStartFacts): void {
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
}
export const isOperatorAnswerBlockedForRun = (id?: string) => runGate.get(id?.trim() ?? "") === "blocked";
/** Whether the running turn has read the operator's own message, or their answer to a question card. */
export const operatorJoinedRun = (id?: string) =>
  runGate.get(id?.trim() ?? "") === "lifted" || runGate.has(wordKey(id));
export function resetOperatorAnswerRunGateForTests(): void {
  runGate.clear();
  joinedRuns.clear();
}
