/**
 * The recent part of a chat, for a Fast voice call started in it (Frank,
 * 2026-11-16: give the realtime model recent chat context when a call
 * starts; "it should know it's not got the whole conversation").
 *
 * The voice bot replays these as the conversation's earlier turns, so the
 * voice can answer "what did I just ask you?" without a tool. Only what was
 * said is given: the operator's messages and the agent's answers, never a
 * tool step, a progress note between tool calls or a system entry. Secrets are
 * masked in full, and the whole is capped at about 2,000 tokens, newest kept.
 * The chat's compaction summary, when there is one, comes as one short item.
 *
 * Pure: the gateway reads the chat (`gateway/voice-recent-chat.ts`) and hands
 * its active path here.
 */

import { redactSensitiveText } from "../logging/redact.js";
import { normalizeInputProvenance } from "../sessions/input-provenance.js";
import { isHttpApiSourceChannel } from "../sessions/remote-author.js";
import { isTypedSystemEntry } from "../sessions/system-entry-reader.js";

/** One message of the chat as the voice is given it. */
export type RealtimeContextMessage = { role: "user" | "assistant"; text: string };

/** What a Fast voice call is given of its chat. */
export type RealtimeVoiceContext = {
  /** The chat's last messages, oldest first. */
  messages: RealtimeContextMessage[];
  /** The chat's compaction summary, clipped, when it has one. */
  summary?: string;
};

/** How many of the chat's last messages a call is given. */
export const RECENT_CHAT_MESSAGES = 10;
/** The ceiling on the messages' text together: about 2,000 tokens. */
export const RECENT_CHAT_MAX_CHARS = 8_000;
/** The ceiling on one message, so one long answer cannot take the whole budget. */
export const RECENT_CHAT_MESSAGE_MAX_CHARS = 2_000;
/** The ceiling on the compaction summary. */
export const RECENT_CHAT_SUMMARY_MAX_CHARS = 1_500;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function textParts(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((part) => {
      const record = asRecord(part);
      return record?.type === "text" && typeof record.text === "string" ? record.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

/** A tool call, in any of the shapes a stored assistant message carries one. */
function isToolStep(part: unknown): boolean {
  const type = asRecord(part)?.type;
  return type === "toolCall" || type === "tool_use" || type === "function_call";
}

/**
 * Whether a user-role message is the operator's own words: no provenance, or
 * an external user's that did not come through an HTTP API. A local agent's
 * message (`inter_session`), a peer's or a public-link visitor's
 * (`remote_peer`), an app's over the HTTP API and the system's own turns are
 * not, and are never given to the voice as the operator's.
 */
function isOperatorsMessage(record: Record<string, unknown>): boolean {
  const provenance = normalizeInputProvenance(record.provenance);
  return !provenance || (provenance.kind === "external_user" && !isHttpApiSourceChannel(provenance.sourceChannel));
}

/**
 * What a stored message said, as the voice is given it, or undefined: a
 * system entry (typed metadata, the legacy key, or the system's own turns),
 * a user message that is not the operator's, a tool result, or an assistant
 * step that called a tool (its text is a progress note, not the answer) is
 * left out.
 */
export function chatMessageForVoice(message: unknown): RealtimeContextMessage | undefined {
  const record = asRecord(message);
  if (!record || isTypedSystemEntry(record)) {
    return undefined;
  }
  if (record.role === "user") {
    if (!isOperatorsMessage(record)) {
      return undefined;
    }
    const text = textParts(record.content).trim();
    return text ? { role: "user", text } : undefined;
  }
  if (record.role === "assistant") {
    if (Array.isArray(record.content) && record.content.some(isToolStep)) {
      return undefined;
    }
    const text = textParts(record.content).trim();
    return text ? { role: "assistant", text } : undefined;
  }
  return undefined;
}

function masked(text: string): string {
  return redactSensitiveText(text, { mode: "tools", fullMask: true });
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/**
 * The chat's recent part for a call: its last `RECENT_CHAT_MESSAGES`
 * messages that were said, each masked and clipped, then trimmed from the
 * oldest until they fit `RECENT_CHAT_MAX_CHARS` (the newest is always kept),
 * and the compaction summary. Undefined when there is neither.
 */
export function buildRealtimeVoiceContext(params: {
  /** The chat's active path, oldest first: stored messages. */
  messages: readonly unknown[];
  summary?: string;
}): RealtimeVoiceContext | undefined {
  const said = params.messages
    .map(chatMessageForVoice)
    .filter((message): message is RealtimeContextMessage => message !== undefined);
  const recent = said
    .slice(-RECENT_CHAT_MESSAGES)
    .map((message) => ({ role: message.role, text: clip(masked(message.text), RECENT_CHAT_MESSAGE_MAX_CHARS) }));
  const kept: RealtimeContextMessage[] = [];
  let total = 0;
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    const message = recent[index];
    if (kept.length > 0 && total + message.text.length > RECENT_CHAT_MAX_CHARS) {
      break;
    }
    kept.unshift(message);
    total += message.text.length;
  }
  const summary = params.summary?.trim()
    ? clip(masked(params.summary.trim()), RECENT_CHAT_SUMMARY_MAX_CHARS)
    : undefined;
  if (kept.length === 0 && !summary) {
    return undefined;
  }
  return { messages: kept, ...(summary ? { summary } : {}) };
}
