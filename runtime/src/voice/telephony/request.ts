/**
 * What a telephony provider's request to /v1/chat/completions tells us, read
 * off the OpenAI-shaped body it sends. Pure.
 *
 * Providers differ in where they put the call, so every fact is looked up
 * along an ORDERED list of candidate paths and the first hit wins. The lists
 * were written from Vapi's custom-LLM request (its `call` object) with the
 * OpenAI `user` field last, as the fallback any provider can set. The mai
 * capture (planning/voice/telephony-bridge-log.md, Lane A) confirms the
 * paths that matter.
 */
import { createHash } from "node:crypto";
import { extractTextFromChatContent } from "../../shared/chat-content.js";
import type { TelephonyCallDirection } from "./entries.js";

/** Where the provider's stable call id may sit; `user` is the last resort. */
export const CALL_ID_PATHS = ["call.id", "callId", "call_id", "metadata.callId", "metadata.call_id", "user"] as const;

/** Where the call token minted by `phone_line prepare` may travel back to us. */
export const CALL_TOKEN_PATHS = [
  "call.metadata.callToken",
  "metadata.callToken",
  "call.assistantOverrides.metadata.callToken",
  "call.assistantOverrides.variableValues.callToken",
  "assistantOverrides.variableValues.callToken",
] as const;

export const CONTROL_URL_PATHS = ["call.monitor.controlUrl", "monitor.controlUrl", "controlUrl"] as const;
export const CALLER_NUMBER_PATHS = ["call.customer.number", "customer.number", "call.from", "from"] as const;
export const LINE_NUMBER_PATHS = ["call.phoneNumber.number", "phoneNumber.number", "call.to", "to"] as const;
export const CALL_TYPE_PATHS = ["call.type", "type"] as const;

export type TelephonyRequest = {
  callId?: string;
  /** Which candidate path produced the call id. */
  callIdPath?: string;
  callToken?: string;
  controlUrl?: string;
  callerNumber?: string;
  lineNumber?: string;
  direction?: TelephonyCallDirection;
  /** The newest caller utterance: the last message when, and only when, it is a user message. */
  utterance?: string;
  /** The provider's copy of the last assistant reply: after a barge-in it is shorter than ours. */
  providerLastAssistantText?: string;
  userMessageCount: number;
  /** The roles of the messages, in order, for diagnostics. */
  roles: string[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function readPath(body: unknown, path: string): unknown {
  let cursor: unknown = body;
  for (const segment of path.split(".")) {
    if (!isRecord(cursor)) {
      return undefined;
    }
    cursor = cursor[segment];
  }
  return cursor;
}

function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/** The first candidate path holding a non-empty string, and which one it was. */
export function firstString(body: unknown, paths: readonly string[]): { value: string; path: string } | undefined {
  for (const path of paths) {
    const value = cleanString(readPath(body, path));
    if (value) {
      return { value, path };
    }
  }
  return undefined;
}

function readDirection(body: unknown): TelephonyCallDirection | undefined {
  const type = firstString(body, CALL_TYPE_PATHS)?.value.toLowerCase();
  if (!type) {
    return undefined;
  }
  if (type.includes("inbound")) {
    return "inbound";
  }
  if (type.includes("outbound")) {
    return "outbound";
  }
  return undefined;
}

function messageText(message: Record<string, unknown>): string | undefined {
  const content = message.content;
  if (typeof content === "string") {
    return cleanString(content);
  }
  return cleanString(extractTextFromChatContent(content));
}

export function readTelephonyRequest(body: unknown): TelephonyRequest {
  const messages = isRecord(body) && Array.isArray(body.messages) ? body.messages.filter(isRecord) : [];
  const roles = messages.map((message) => (typeof message.role === "string" ? message.role : "?"));
  const last = messages.at(-1);
  const utterance = last && last.role === "user" ? messageText(last) : undefined;
  let providerLastAssistantText: string | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "assistant") {
      providerLastAssistantText = messageText(message);
      break;
    }
  }
  const callId = firstString(body, CALL_ID_PATHS);
  return {
    ...(callId ? { callId: callId.value, callIdPath: callId.path } : {}),
    ...(firstString(body, CALL_TOKEN_PATHS) ? { callToken: firstString(body, CALL_TOKEN_PATHS)?.value } : {}),
    ...(firstString(body, CONTROL_URL_PATHS) ? { controlUrl: firstString(body, CONTROL_URL_PATHS)?.value } : {}),
    ...(firstString(body, CALLER_NUMBER_PATHS) ? { callerNumber: firstString(body, CALLER_NUMBER_PATHS)?.value } : {}),
    ...(firstString(body, LINE_NUMBER_PATHS) ? { lineNumber: firstString(body, LINE_NUMBER_PATHS)?.value } : {}),
    ...(readDirection(body) ? { direction: readDirection(body) } : {}),
    ...(utterance ? { utterance } : {}),
    ...(providerLastAssistantText ? { providerLastAssistantText } : {}),
    userMessageCount: roles.filter((role) => role === "user").length,
    roles,
  };
}

/**
 * A diagnostic line that never carries content: the body's top-level keys,
 * which candidate paths resolved (by name), and the message roles. Gated by
 * EASY_TELEPHONY_DEBUG at the call site and removed once the capture lands.
 */
export function describeTelephonyRequestForDebug(body: unknown): string {
  const keys = isRecord(body) ? Object.keys(body).slice(0, 30).join(",") : typeof body;
  const resolved = (label: string, paths: readonly string[]) => {
    const hit = firstString(body, paths);
    return `${label}=${hit ? hit.path : "none"}`;
  };
  const request = readTelephonyRequest(body);
  const callKeys = isRecord(body) && isRecord(body.call) ? Object.keys(body.call).slice(0, 40).join(",") : "none";
  return [
    `keys=[${keys}]`,
    `call.keys=[${callKeys}]`,
    resolved("callId", CALL_ID_PATHS),
    resolved("callToken", CALL_TOKEN_PATHS),
    resolved("controlUrl", CONTROL_URL_PATHS),
    resolved("caller", CALLER_NUMBER_PATHS),
    resolved("line", LINE_NUMBER_PATHS),
    `direction=${request.direction ?? "none"}`,
    `roles=[${request.roles.join(",")}]`,
    `utterance=${request.utterance ? `${request.utterance.length}chars` : "none"}`,
    `lastAssistant=${request.providerLastAssistantText ? `${request.providerLastAssistantText.length}chars` : "none"}`,
  ].join(" ");
}

function normalizeSpeech(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Did the caller cut the last reply short? The provider sends back what was
 * actually spoken, so a strict, shorter prefix of what we said is a barge-in.
 * Equal text, or text that is not a prefix at all (a different reply, the
 * provider's own greeting), is not.
 */
export function detectBargeIn(ours: string | undefined, theirs: string | undefined): boolean {
  if (!ours || !theirs) {
    return false;
  }
  const spoken = normalizeSpeech(theirs);
  const said = normalizeSpeech(ours);
  return spoken.length > 0 && spoken.length < said.length && said.startsWith(spoken);
}

/** One key per utterance, so a provider retry of the same turn is discarded before the model. */
export function callerUtteranceIdempotencyKey(callId: string, userMessageCount: number, text: string): string {
  const digest = createHash("sha256").update(text, "utf8").digest("base64url").slice(0, 16);
  return `caller:${callId}:${userMessageCount}:${digest}`;
}

/** Numbers compare without the spacing and punctuation providers and people add. */
export function normalizePhoneNumber(value: string): string {
  return value.replace(/[\s().-]/g, "");
}

export function isOperatorNumber(candidate: string | undefined, operatorNumbers: string[]): boolean {
  if (!candidate) {
    return false;
  }
  const normalized = normalizePhoneNumber(candidate);
  return normalized.length > 0 && operatorNumbers.some((number) => normalizePhoneNumber(number) === normalized);
}
