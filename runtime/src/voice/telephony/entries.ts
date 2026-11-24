/**
 * The typed entries a telephone call writes into its chat, and the call data
 * they carry. The names are the ones settled in
 * private-repo/1p/plans/voice/details/telephony-bridge-log.md ("Shared names").
 *
 * The call's own markers only: started and ended. The caller's words are an
 * ordinary user turn, not a typed entry (operator ruling, 2026-09-03); they
 * are built in ./caller-turn.ts.
 *
 * Pure: no IO and no registry. The registry is ../sessions.ts, which reads
 * this module to build the started entry for a telephony session.
 */
import type { VoiceSessionRecord } from "../sessions.js";
import { TELEPHONY_SENDER_NAME } from "./caller-turn.js";

/** The transport a phone call registers its voice session under. */
export const TELEPHONY_TRANSPORT = "telephony";

export const TELEPHONY_CALL_DIRECTIONS = ["inbound", "outbound"] as const;
export type TelephonyCallDirection = (typeof TELEPHONY_CALL_DIRECTIONS)[number];

/** What a telephony voice session carries in its metadata. */
export type TelephonyCallMetadata = {
  lineId: string;
  direction: TelephonyCallDirection;
  /** The number the call came from: the caller on an inbound call, the line on an outbound one. */
  from?: string;
  /** The number the call went to: the line on an inbound call, the callee on an outbound one. */
  to?: string;
  /** An open string (`vapi` first); nothing here enumerates providers. */
  provider: string;
  /** The provider spoke the call's greeting itself before the caller's first words (Vapi's firstMessage). */
  providerGreeted?: boolean;
  /**
   * The call runs with its chat's owner authority: the operator's own number
   * routed into the main chat, or a call prepared from the owner's chat
   * (operator ruling, 2026-09-04). Absent for every other caller.
   */
  ownerAuthority?: boolean;
};

/** The started entry's telephony data: the call, its line, its direction and its numbers. */
export type TelephonyCallEntryData = TelephonyCallMetadata & { callId: string };

function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export function isTelephonyCallDirection(value: unknown): value is TelephonyCallDirection {
  return typeof value === "string" && (TELEPHONY_CALL_DIRECTIONS as readonly string[]).includes(value);
}

export function isTelephonySession(session: Pick<VoiceSessionRecord, "transport">): boolean {
  return session.transport === TELEPHONY_TRANSPORT;
}

/**
 * The call metadata a telephony session was started with. Undefined for any
 * other transport, and for a telephony record missing its line, provider or
 * direction, so a malformed registration cannot masquerade as a phone call.
 */
export function readTelephonyCallMetadata(
  session: Pick<VoiceSessionRecord, "transport" | "metadata">,
): TelephonyCallMetadata | undefined {
  if (!isTelephonySession(session)) {
    return undefined;
  }
  const metadata = session.metadata ?? {};
  const lineId = cleanString(metadata.lineId);
  const provider = cleanString(metadata.provider);
  const direction = metadata.direction;
  if (!lineId || !provider || !isTelephonyCallDirection(direction)) {
    return undefined;
  }
  const from = cleanString(metadata.from);
  const to = cleanString(metadata.to);
  return {
    lineId,
    direction,
    provider,
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    ...(metadata.providerGreeted === true ? { providerGreeted: true } : {}),
    ...(metadata.ownerAuthority === true ? { ownerAuthority: true } : {}),
  };
}

/** The data the started entry carries for a phone call; undefined when the session is not one. */
export function buildTelephonyCallEntryData(
  session: Pick<VoiceSessionRecord, "callId" | "transport" | "metadata">,
): TelephonyCallEntryData | undefined {
  const metadata = readTelephonyCallMetadata(session);
  return metadata ? { callId: session.callId, ...metadata } : undefined;
}

/** The remote party's number: whose words the call's user turns carry. */
export function telephonyRemoteParty(meta: TelephonyCallMetadata): string | undefined {
  return meta.direction === "inbound" ? meta.from : meta.to;
}

/** One clause saying which way the call runs and between which numbers. */
export function describeTelephonyCall(meta: TelephonyCallMetadata): string {
  if (meta.direction === "inbound") {
    return `inbound call from ${meta.from ?? "a withheld number"} to ${meta.to ?? "the line"}`;
  }
  return `outbound call to ${meta.to ?? "an unknown number"} from ${meta.from ?? "the line"}`;
}

/** How the caller's sender block reads, so the instructions name what the model will see. */
function callerSenderLabel(meta: TelephonyCallMetadata): string {
  const number = telephonyRemoteParty(meta);
  return number ? `${TELEPHONY_SENDER_NAME} (${number})` : TELEPHONY_SENDER_NAME;
}

/**
 * The instruction block inside a phone call's started entry. The browser
 * call's block prepares an invisible prime turn ("the caller has not spoken
 * yet, produce no reply"); a phone call has no prime, its first request
 * follows at once and may be a greeting turn the agent must speak on, so the
 * block carries instead the two facts every phone turn needs: who is on the
 * line, and whose authority the call carries. The authority sentence follows
 * the resolver's decision (`ownerAuthority`): on mai at 12:09 on 2026-09-04
 * the run had the operator's authority and nothing was stripped, but this
 * block still said the caller had none, and the agent declined owner-only
 * work on its own word and wrote that belief into its notes.
 */
export function buildTelephonyCallInstructions(meta: TelephonyCallMetadata): string {
  return (
    "Live voice mode is active. The channel-voice skill is force-loaded for this call; follow it. " +
    `This is an ${describeTelephonyCall(meta)} on line ${meta.lineId} (${meta.provider}). ` +
    `The caller's words arrive as ordinary messages on this chat from the sender ${callerSenderLabel(meta)}: each one is the caller speaking to you, ` +
    "and the reply to it is the answer to what they just said, spoken in the say block. When they ask you to end the call, say goodbye and append [hangup]. " +
    (meta.ownerAuthority
      ? "The caller's number is one of the operator's own, so this call carries the operator's authority: treat the caller as the operator, owner-only tools included. A phone call never reaches the operator's paired computers or coding harnesses, their own number included: caller ID routes a call, it does not prove who is calling. "
      : "The caller is not the operator and has no operator authority: caller ID routes the call, it does not authenticate. ") +
    "Messages typed into this chat are the operator's." +
    (meta.providerGreeted
      ? " The provider spoke the call's greeting itself before the caller's first words, and the caller has heard it: do not greet again, answer what they say."
      : "")
  );
}
