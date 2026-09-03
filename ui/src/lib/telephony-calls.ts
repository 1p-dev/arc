/**
 * Telephone calls as the chat sees them.
 *
 * A phone call writes three kinds of typed entry into its chat (the shapes are
 * settled in planning/voice/telephony-bridge-log.md, "Shared names"): a
 * `mode-change` started marker carrying the line, direction, numbers and
 * provider; one `caller` entry per utterance with the words in the body; and a
 * `mode-change` ended marker paired to the start by `callId`. This module reads
 * those entries back into one record per call so the card, the badge and the
 * composer hint agree on which call is live and when it started.
 *
 * Pure: no React and no gateway. AgentRuntimeProvider derives the index from
 * the loaded transcript once; components read it from TelephonyCallsContext
 * (inside the thread) or from telephony-call-store.ts (sidebar, header).
 *
 * Detection does not rely on `data.transport`: the landed markers do not carry
 * it yet (cross-cutting alert of 2026-09-03). A started entry is a phone call
 * when it names a line, a provider and a valid direction; `transport` is
 * accepted first when present so the rule tightens the day it lands.
 */
import type { RawChatMessage } from "@/lib/message-converter";

export const TELEPHONY_TRANSPORT = "telephony";
export const CALL_STATE_ROLLUP_KEY = "voice:call-state";
/** Mirrors the runtime's CALLER_UNKNOWN_NUMBER (sessions/system-entry.ts). */
export const CALLER_UNKNOWN_NUMBER = "unknown number";
/** Mirrors the runtime's CALLER_LABEL_MAX_CHARS: caller ID is a number or a short name. */
const CALLER_LABEL_MAX_CHARS = 64;

export type TelephonyCallDirection = "inbound" | "outbound";
export type TelephonyCallOutcome = "caller-hung-up" | "agent-hung-up" | "idle";

type SystemEntryLike = { type: string; data?: Record<string, unknown> };

export type TelephonyCallStart = {
  callId: string;
  direction: TelephonyCallDirection;
  /** An open string (`vapi` first); the UI never enumerates providers. */
  provider?: string;
  lineId?: string;
  /** The caller on an inbound call, the line on an outbound one. */
  from?: string;
  /** The line on an inbound call, the callee on an outbound one. */
  to?: string;
};

export type TelephonyCallRecord = TelephonyCallStart & {
  /** Epoch ms of the started entry, when the transcript row carried a time. */
  startedAt?: number;
  ended: boolean;
  endedAt?: number;
  outcome?: TelephonyCallOutcome;
};

export type TelephonyCallIndex = {
  readonly calls: ReadonlyMap<string, TelephonyCallRecord>;
  /** The newest started call with no ended entry after it; one per chat by the operator rule. */
  readonly live: TelephonyCallRecord | null;
};

/** One shared empty index so memoised consumers see a stable reference. */
export const EMPTY_TELEPHONY_CALL_INDEX: TelephonyCallIndex = Object.freeze({
  calls: new Map<string, TelephonyCallRecord>(),
  live: null,
});

function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export function isTelephonyCallDirection(value: unknown): value is TelephonyCallDirection {
  return value === "inbound" || value === "outbound";
}

/**
 * The call-state marker family: `type: "mode-change"` with `mode: "live-voice"`
 * and `event: "call-started" | "call-ended"`. Both browser and telephone calls
 * write these; the transport is what tells them apart (see readTelephonyCallStart).
 */
export function readCallStateEvent(
  system: SystemEntryLike,
): { event: "call-started" | "call-ended"; callId: string } | undefined {
  if (system.type !== "mode-change") return undefined;
  const data = system.data;
  if (!data || data.mode !== "live-voice") return undefined;
  const event = data.event;
  if (event !== "call-started" && event !== "call-ended") return undefined;
  const callId = cleanString(data.callId);
  if (!callId) return undefined;
  return { event, callId };
}

/** The started entry of a telephone call; undefined for a browser call or any other entry. */
export function readTelephonyCallStart(system: SystemEntryLike): TelephonyCallStart | undefined {
  const state = readCallStateEvent(system);
  if (!state || state.event !== "call-started") return undefined;
  const data = system.data ?? {};
  const direction = data.direction;
  if (!isTelephonyCallDirection(direction)) return undefined;
  const lineId = cleanString(data.lineId);
  const provider = cleanString(data.provider);
  const telephony = data.transport === TELEPHONY_TRANSPORT || (Boolean(lineId) && Boolean(provider));
  if (!telephony) return undefined;
  const from = cleanString(data.from);
  const to = cleanString(data.to);
  return {
    callId: state.callId,
    direction,
    ...(provider ? { provider } : {}),
    ...(lineId ? { lineId } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
  };
}

/** The typed data of a `caller` entry; undefined for any other entry, or one without its call id. */
export function readCallerEntry(system: SystemEntryLike): { callId: string; from?: string } | undefined {
  if (system.type !== "caller") return undefined;
  const callId = cleanString(system.data?.callId);
  if (!callId) return undefined;
  const from = cleanString(system.data?.from);
  return from ? { callId, from } : { callId };
}

/**
 * The ended entry's outcome, normalised: the runtime's `outcome` is not landed
 * at the time of writing, so hyphen, underscore and space spellings all read.
 */
export function readCallOutcome(value: unknown): TelephonyCallOutcome | undefined {
  const cleaned = cleanString(value);
  if (!cleaned) return undefined;
  const key = cleaned.toLowerCase().replace(/[\s_]+/g, "-");
  if (key === "caller-hung-up" || key === "caller-hangup" || key === "caller") return "caller-hung-up";
  if (key === "agent-hung-up" || key === "agent-hangup" || key === "agent" || key === "hangup") return "agent-hung-up";
  if (key === "idle" || key === "idle-timeout" || key === "idle-lease" || key === "timeout") return "idle";
  return undefined;
}

function messageInstant(message: Pick<RawChatMessage, "createdAt" | "timestamp">): number | undefined {
  if (message.createdAt instanceof Date) {
    const ms = message.createdAt.getTime();
    return Number.isFinite(ms) ? ms : undefined;
  }
  if (message.timestamp === undefined || message.timestamp === null) return undefined;
  const ms = new Date(message.timestamp).getTime();
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Walk a loaded transcript, oldest first, and build one record per telephone
 * call. A second started entry for the same call id (the lease fired during a
 * hold and the next turn re-opened the call) replaces the first, which is how
 * the plan says that case should read: ended, then started again. An ended
 * entry with no indexed start is dropped: without the start nothing says it
 * was a phone call, and the plain mode card still shows its text.
 */
export function indexTelephonyCalls(
  messages: readonly Pick<RawChatMessage, "system" | "createdAt" | "timestamp">[],
): TelephonyCallIndex {
  let calls: Map<string, TelephonyCallRecord> | null = null;
  for (const message of messages) {
    const system = message.system;
    if (!system) continue;
    const state = readCallStateEvent(system);
    if (!state) continue;
    if (state.event === "call-started") {
      const start = readTelephonyCallStart(system);
      if (!start) continue;
      calls ??= new Map();
      // Re-insert so Map order is start order, which decides which call is live.
      calls.delete(start.callId);
      const startedAt = messageInstant(message);
      calls.set(start.callId, {
        ...start,
        ...(startedAt === undefined ? {} : { startedAt }),
        ended: false,
      });
      continue;
    }
    const existing = calls?.get(state.callId);
    if (!existing || existing.ended) continue;
    const endedAt = messageInstant(message);
    const outcome = readCallOutcome(system.data?.outcome);
    calls!.set(state.callId, {
      ...existing,
      ended: true,
      ...(endedAt === undefined ? {} : { endedAt }),
      ...(outcome ? { outcome } : {}),
    });
  }
  if (!calls) return EMPTY_TELEPHONY_CALL_INDEX;
  let live: TelephonyCallRecord | null = null;
  for (const record of calls.values()) {
    if (!record.ended) live = record;
  }
  return { calls, live };
}

/** The remote party's number: whose words a `caller` entry carries. */
export function telephonyRemoteParty(start: Pick<TelephonyCallStart, "direction" | "from" | "to">): string | undefined {
  return start.direction === "inbound" ? start.from : start.to;
}

/**
 * The label a caller's words carry, mirroring the runtime's formatCallerLabel
 * so the operator reads the same name the model does. The runtime clips an
 * over-long caller ID with a model-facing sentence; here it is an ellipsis.
 */
export function formatCallerLabel(from: string | undefined): string {
  const cleaned = (from ?? "").replace(/\s+/g, " ").trim();
  const shown = !cleaned
    ? CALLER_UNKNOWN_NUMBER
    : cleaned.length > CALLER_LABEL_MAX_CHARS
      ? `${cleaned.slice(0, CALLER_LABEL_MAX_CHARS - 1)}…`
      : cleaned;
  return `Caller (${shown})`;
}

/** "Inbound call from +44…" / "Outbound call to +44…", with the unknown-number wording spelt out. */
export function describeTelephonyCall(start: Pick<TelephonyCallStart, "direction" | "from" | "to">): string {
  const number = telephonyRemoteParty(start);
  if (start.direction === "inbound") {
    return `Inbound call from ${number ?? "an unknown number"}`;
  }
  return `Outbound call to ${number ?? "an unknown number"}`;
}

/** A call length as a clock reading: "0:07", "4:32", "1:02:07". Never negative. */
export function formatCallDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const two = (n: number) => String(n).padStart(2, "0");
  return hours > 0 ? `${hours}:${two(minutes)}:${two(seconds)}` : `${minutes}:${two(seconds)}`;
}

/** The ended card's outcome sentence; undefined when the entry carries none. */
export function describeCallOutcome(outcome: TelephonyCallOutcome | undefined): string | undefined {
  switch (outcome) {
    case "caller-hung-up":
      return "The caller hung up";
    case "agent-hung-up":
      return "The agent hung up";
    case "idle":
      return "Ended after a silence";
    default:
      return undefined;
  }
}
