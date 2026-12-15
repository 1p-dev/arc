/**
 * Telephone calls as the chat sees them.
 *
 * A phone call writes two typed markers into its chat (the shapes are settled
 * in private-repo/1p/plans/voice/details/telephony-bridge-log.md, "Shared names"): a `mode-change`
 * started marker carrying the line, direction, numbers and provider, and a
 * `mode-change` ended marker paired to the start by `callId`. This module reads
 * those markers back into one record per call so the cards, the badge and the
 * live banner agree on which call is live and when it started. The caller's
 * words are ordinary user turns stamped `senderLabel` by the runtime's
 * chat-sanitize.ts (Lane A2, 2026-09-03), read by parseCallerSenderLabel.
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

export type TelephonyCallDirection = "inbound" | "outbound";
/** The runtime's TELEPHONY_OUTCOME_BY_REASON values plus TELEPHONY_OUTCOME_PROVIDER_REFUSED
 *  (runtime/src/voice/telephony/exit.ts): the last one when we ended the call on our side but
 *  the provider refused the end request, so the line may still be up. `time-limit` and
 *  `provider-ended` are the provider's own ends (outcomeForProviderReason); the ended entry's
 *  `reason` carries the provider's wording verbatim for the second. */
export type TelephonyCallOutcome =
  | "caller-hung-up"
  | "agent-hung-up"
  | "operator-hung-up"
  | "idle"
  | "stale-at-boot"
  | "unanswered"
  | "provider-refused-hangup"
  | "time-limit"
  | "provider-ended"
  | "joined-main";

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
  /** The provider's own end reason, verbatim, when the ended entry carried one. */
  reason?: string;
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
): { callId: string; outcome?: TelephonyCallOutcome; reason?: string } | undefined {
  const state = readCallStateEvent(system);
  if (!state || state.event !== "call-ended") return undefined;
  if (cleanString(system.data?.transport) !== TELEPHONY_TRANSPORT) return undefined;
  const outcome = readCallOutcome(system.data?.outcome);
  const reason = cleanString(system.data?.reason);
  return {
    callId: state.callId,
    ...(outcome ? { outcome } : {}),
    ...(reason ? { reason } : {}),
  };
}

/** A caller turn's identity. The number is absent when the provider withheld it. */
export type CallerSender = { number?: string };

const CALLER_SENDER_LABEL_RE = /^Caller(?:\s*\((.*)\))?$/;

/**
 * The runtime stamps a caller's user turn with `senderLabel` exactly
 * `Caller (<number>)`, or `Caller` alone when the number was withheld: the
 * label comes from `resolveSenderLabel` (runtime/src/channels/sender-label.ts)
 * and is stamped on the stored message by `stripEnvelopeFromMessage`
 * (runtime/src/gateway/chat-sanitize.ts) when it strips the untrusted-sender
 * envelope for display. Anything else, including a channel sender merely
 * named with the word, is not a caller.
 */
export function parseCallerSenderLabel(label: unknown): CallerSender | undefined {
  const cleaned = cleanString(label);
  if (!cleaned) return undefined;
  const match = CALLER_SENDER_LABEL_RE.exec(cleaned);
  if (!match) return undefined;
  const number = cleanString(match[1]);
  return number ? { number } : {};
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
  if (key === "time-limit" || key === "max-duration" || key === "duration-exceeded") return "time-limit";
  if (key === "provider-ended" || key === "provider") return "provider-ended";
  if (key === "joined-main" || key === "moved-to-main") return "joined-main";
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
        ...(end.reason ? { reason: end.reason } : {}),
      });
      continue;
    }
    const outcome = readCallOutcome(system.data?.outcome);
    const reason = cleanString(system.data?.reason);
    calls!.set(state.callId, {
      ...existing,
      ended: true,
      ...(endedAt === undefined ? {} : { endedAt }),
      ...(outcome ? { outcome } : {}),
      ...(reason ? { reason } : {}),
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

/** The caller entry's identity row: "Caller · +44 ...", or "Caller" alone when the number was withheld. */
export function callerIdentityLabel(number: string | undefined): string {
  const cleaned = (number ?? "").replace(/\s+/g, " ").trim();
  return cleaned ? `Caller · ${cleaned}` : "Caller";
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

/** The ended card's outcome sentence; undefined when the entry carries none. `reason` is the provider's wording, shown for its own ends. */
export function describeCallOutcome(outcome: TelephonyCallOutcome | undefined, reason?: string): string | undefined {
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
    case "time-limit":
      return "Ended at the time limit";
    case "provider-ended":
      return reason ? `Ended by the provider (${reason})` : "Ended by the provider";
    case "joined-main":
      return "Joined the main chat after PIN check";
    default:
      return undefined;
  }
}
