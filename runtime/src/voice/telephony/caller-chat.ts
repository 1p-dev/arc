/**
 * Where an inbound caller's words go: the one lookup for every
 * number-to-chat rule on a line (operator ruling, 2026-09-04).
 *
 * In order: a binding for the caller's number (`main`, `per-call`, or one of
 * the agent's chats); one of the operator's numbers, which is a binding to
 * `main` in all but name; the line's policy, `per-caller` giving each
 * number one chat that every call from it continues, the way channels give
 * each sender one chat since #437, or `per-call` giving every call a chat
 * of its own; and a withheld number, which no chat can be named for, to a
 * per-call chat. Authority is decided elsewhere, from the operator numbers
 * alone: a binding to `main` routes, it does not authenticate.
 *
 * The per-caller key is the repo's canonical direct shape, built with the
 * same helper the channels use: `agent:<agentId>:telephony:<lineId>:direct:<E.164>`.
 */
import { buildAgentMainSessionKey, buildAgentPeerSessionKey } from "../../routing/session-key.js";
import { buildVoiceSessionKey } from "../sessions.js";
import {
  DEFAULT_PHONE_LINE_CALLER_CHATS,
  PHONE_LINE_BINDING_MAIN,
  PHONE_LINE_BINDING_PER_CALL,
  type PhoneLineBinding,
  type PhoneLineRecord,
} from "./line-store.js";
import { samePhoneNumber, toE164 } from "./phone-number.js";
import { matchOperatorNumber } from "./request.js";

/** The channel segment of a per-caller chat key. */
export const TELEPHONY_CHANNEL = "telephony";

export type CallerChatRoute =
  | { kind: "bound"; sessionKey: string; binding: PhoneLineBinding }
  | { kind: "operator"; sessionKey: string; operatorNumber: string }
  | { kind: "per-caller"; sessionKey: string; callerNumber: string }
  | { kind: "per-call"; sessionKey: string; why: "policy" | "withheld" | "unparsable" };

export type CallerChatRouteKind = CallerChatRoute["kind"];

/** The stable chat for one caller on one line. */
export function buildCallerChatSessionKey(params: { agentId: string; lineId: string; callerNumber: string }): string {
  return buildAgentPeerSessionKey({
    agentId: params.agentId,
    channel: TELEPHONY_CHANNEL,
    accountId: params.lineId,
    peerKind: "direct",
    peerId: params.callerNumber,
  });
}

/** The chat a binding names: `main`, a fresh per-call chat, or the session key itself. */
function bindingSessionKey(
  binding: PhoneLineBinding,
  params: { agentId: string; callId: string; mainKey?: string },
): string {
  if (binding.chat === PHONE_LINE_BINDING_MAIN) {
    return buildAgentMainSessionKey({ agentId: params.agentId, mainKey: params.mainKey });
  }
  if (binding.chat === PHONE_LINE_BINDING_PER_CALL) {
    return buildVoiceSessionKey(params.agentId, params.callId);
  }
  return binding.chat;
}

export function resolveInboundCallerChat(params: {
  line: PhoneLineRecord;
  callerNumber?: string;
  callId: string;
  /** The agent's main chat key segment; the config default when absent. */
  mainKey?: string;
}): CallerChatRoute {
  const { line, callId } = params;
  const agentId = line.agentId;
  const perCall = (why: "policy" | "withheld" | "unparsable"): CallerChatRoute => ({
    kind: "per-call",
    sessionKey: buildVoiceSessionKey(agentId, callId),
    why,
  });
  const callerNumber = params.callerNumber?.trim();
  if (!callerNumber) {
    return perCall("withheld");
  }
  const binding = (line.bindings ?? []).find((rule) => samePhoneNumber(callerNumber, rule.number));
  if (binding) {
    return {
      kind: "bound",
      sessionKey: bindingSessionKey(binding, { agentId, callId, mainKey: params.mainKey }),
      binding,
    };
  }
  const operatorNumber = matchOperatorNumber(callerNumber, line.operatorNumbers);
  if (operatorNumber !== undefined) {
    return {
      kind: "operator",
      sessionKey: buildAgentMainSessionKey({ agentId, mainKey: params.mainKey }),
      operatorNumber,
    };
  }
  if ((line.callerChats ?? DEFAULT_PHONE_LINE_CALLER_CHATS) === "per-call") {
    return perCall("policy");
  }
  const e164 = toE164(callerNumber);
  if (!e164) {
    // A number the parser cannot read is no key for a stable chat.
    return perCall("unparsable");
  }
  return {
    kind: "per-caller",
    sessionKey: buildCallerChatSessionKey({ agentId, lineId: line.lineId, callerNumber: e164 }),
    callerNumber: e164,
  };
}

/** The decision in a few words, for the resolver's first-turn journal line. */
export function describeCallerChatRoute(route: CallerChatRoute): string {
  switch (route.kind) {
    case "bound":
      return `bound to ${route.binding.chat === PHONE_LINE_BINDING_MAIN || route.binding.chat === PHONE_LINE_BINDING_PER_CALL ? `${route.binding.chat} (${route.sessionKey})` : route.sessionKey}`;
    case "operator":
      return `the main chat ${route.sessionKey} (operator number ${route.operatorNumber})`;
    case "per-caller":
      return `per-caller chat ${route.sessionKey}`;
    case "per-call":
      return `per-call chat ${route.sessionKey} (${route.why === "policy" ? "line policy" : route.why === "withheld" ? "number withheld" : "number unreadable"})`;
  }
}
