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
 * Detection reads `data.transport` first (`telephony` for a phone call,
 * `pipecat` for the browser; landed in ab1456dc1 the same day the card was
 * built). Markers written before that carry no transport, so for those a
 * started entry is a phone call when it names a line, a provider and a valid
 * direction. An ended entry with `transport: "telephony"` is indexed even when
 * its start is outside the loaded history; one without a transport and without
 * a loaded start is left alone, since nothing says it was a phone call.
 */
import type { RawChatMessage } from "@/lib/message-converter";

export const TELEPHONY_TRANSPORT = "telephony";
export const CALL_STATE_ROLLUP_KEY = "voice:call-state";
/** Mirrors the runtime's CALLER_UNKNOWN_NUMBER (sessions/system-entry.ts). */
export const CALLER_UNKNOWN_NUMBER = "unknown number";
/** Mirrors the runtime's CALLER_LABEL_MAX_CHARS: caller ID is a number or a short name. */
const CALLER_LABEL_MAX_CHARS = 64;

export type TelephonyCallDirection = "inbound" | "outbound";
/** The runtime's TELEPHONY_OUTCOME_BY_REASON values plus TELEPHONY_OUTCOME_PROVIDER_REFUSED
 *  (runtime/src/voice/telephony/exit.ts): the last one when we ended the call on our side but
 *  the provider refused the end request, so the line may still be up. */
export type TelephonyCallOutcome =
  | "caller-hung-up"
  | "agent-hung-up"
  | "operator-hung-up"
  | "idle"
  | "stale-at-boot"
  | "unanswered"
  | "provider-refused-hangup";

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

export type TelephonyCallRecord = {
  callId: string;
  /** Absent, like the numbers, when only the ended entry is in the loaded history. */
  direction?: TelephonyCallDirection;
  provider?: string;
  lineId?: string;
  from?: string;
  to?: string;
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
  const transport = cleanString(data.transport);
  // A marker that names its transport is believed; one that predates the
  // field is a phone call only when it names a line and a provider.
  if (transport !== undefined ? transport !== TELEPHONY_TRANSPORT : !(lineId && provider)) return undefined;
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

/** The ended entry of a telephone call that says so itself (`transport: "telephony"`). */
export function readTelephonyCallEnd(
  system: SystemEntryLike,
): { callId: string; outcome?: TelephonyCallOutcome } | undefined {
  const state = readCallStateEvent(system);
  if (!state || state.event !== "call-ended") return undefined;
  if (cleanString(system.data?.transport) !== TELEPHONY_TRANSPORT) return undefined;
  const outcome = readCallOutcome(system.data?.outcome);
  return outcome ? { callId: state.callId, outcome } : { callId: state.callId };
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
  if (key === "operator-hung-up" || key === "operator-hangup" || key === "operator") return "operator-hung-up";
  if (key === "idle" || key === "idle-timeout" || key === "idle-lease" || key === "timeout") return "idle";
  if (key === "stale-at-boot" || key === "stale") return "stale-at-boot";
  if (key === "unanswered" || key === "no-answer" || key === "not-answered") return "unanswered";
  if (key === "provider-refused-hangup" || key === "provider-refused" || key === "refused-hangup") {
    return "provider-refused-hangup";
  }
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
 * entry with no indexed start is kept only when it names its transport;
 * otherwise nothing says it was a phone call, and the plain mode card still
 * shows its text.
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
    if (existing?.ended) continue;
    const endedAt = messageInstant(message);
    if (!existing) {
      const end = readTelephonyCallEnd(system);
      if (!end) continue;
      calls ??= new Map();
      calls.set(end.callId, {
        callId: end.callId,
        ended: true,
        ...(endedAt === undefined ? {} : { endedAt }),
        ...(end.outcome ? { outcome: end.outcome } : {}),
      });
      continue;
    }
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

/** The number alone, in the label's wording: the cleaned caller ID, or the unknown-number phrase. */
export function callerNumberLabel(from: string | undefined): string {
  const label = formatCallerLabel(from);
  return label.slice("Caller (".length, -1);
}

/** The caller entry's identity row, "Caller · +44 ...", the unknown-number wording kept. */
export function callerIdentityLabel(from: string | undefined): string {
  return `Caller · ${callerNumberLabel(from)}`;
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
    case "operator-hung-up":
      return "You hung up";
    case "idle":
      return "Ended after a silence";
    case "stale-at-boot":
      return "Ended when the runtime restarted";
    case "unanswered":
      return "Not answered";
    case "provider-refused-hangup":
      // Never a clean end: our side hung up, the provider would not.
      return "Ended here; the provider refused to hang up";
    default:
      return undefined;
  }
}
