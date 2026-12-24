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

export function recordOperatorAnswerRunStart(runId: string, f: OperatorAnswerRunStartFacts): void {
  if ((runId.trim() === f.sessionId?.trim() || runGate.get(runId.trim()) !== "lifted") && isNonOperatorStartedRun(f)) {
    setRunGate(runId, "blocked");
  }
}

export const allowOperatorAnswerForRun = (id?: string) => setRunGate(id, "lifted");
export const blockOperatorAnswerForRun = (id?: string) => setRunGate(id, "blocked");
export const clearOperatorAnswerRunGate = (id?: string) => void runGate.delete(id?.trim() ?? "");
export const isOperatorAnswerBlockedForRun = (id?: string) => runGate.get(id?.trim() ?? "") === "blocked";
export const resetOperatorAnswerRunGateForTests = () => runGate.clear();
