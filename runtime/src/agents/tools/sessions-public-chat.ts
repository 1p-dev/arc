/**
 * How the session tools hand over a public chat they were allowed to read.
 *
 * A public chat is a public sandboxed agent's (`sessions/public-chat.ts`); a
 * reader gets one only when it is the chat's own agent or opted in with
 * `publicChats: true`, and then every line of it is a stranger's words or was
 * written in reply to them (audit item A3). So each message names its speaker
 * outside the fence, decided here rather than read from the message, and its
 * text goes inside an untrusted fence. A message keeps only the fields a
 * reader needs and the platform owns: anything else on a public chat's row
 * (a sender's self-chosen name in its provenance, say) is the visitor's too,
 * and nothing reads it from here.
 */

import { LEGACY_TRANSCRIPT_KEYS } from "../../canon/legacy-names.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { chatRowSpeaker } from "../../sessions/chat-row-speaker.js";
import { chatFenceSender, fenceChatText, UNTRUSTED_CHAT_NOTICE } from "../../sessions/public-chat.js";
import { historyMessageLabel, historyRecord, isSystemHistoryMessage } from "./sessions-history-format.js";

/** The fields a public chat's message keeps: the platform's own, and its text (fenced). */
const KEPT_FIELDS = [
  "role",
  "content",
  "text",
  "timestamp",
  "__playerOne",
  "turnLabel",
  "playerOneSystem",
  LEGACY_TRANSCRIPT_KEYS.system,
  "toolName",
  "toolCallId",
  "isError",
  "api",
  "provider",
  "model",
  "stopReason",
  "usage",
  "cost",
] as const;

function capitalised(label: string): string {
  return label ? `${label[0].toUpperCase()}${label.slice(1)}` : label;
}

/**
 * Who said a message of a public chat: every user row is a visitor's, an
 * assistant row the chat's agent's, a typed system entry the platform's.
 */
export function publicChatMessageLabel(message: unknown, sessionKey: string): string {
  const record = historyRecord(message);
  if (!record || isSystemHistoryMessage(record) || (record.role !== "user" && record.role !== "assistant")) {
    return historyMessageLabel(message);
  }
  return capitalised(
    chatRowSpeaker({ sessionKey, docType: "session_message", role: String(record.role), publicChat: true }).label,
  );
}

function fenceFrom(label: string, sessionKey: string, publicChat = true): string {
  return chatFenceSender({ label, agentId: resolveAgentIdFromSessionKey(sessionKey), publicChat });
}

function fenceBlock(block: unknown, fence: (text: string) => string): unknown {
  if (typeof block === "string") {
    return fence(block);
  }
  const record = historyRecord(block);
  if (!record) {
    return block;
  }
  const copy: Record<string, unknown> = { ...record };
  for (const field of ["text", "thinking", "partialJson"]) {
    if (typeof copy[field] === "string") {
      copy[field] = fence(copy[field]);
    }
  }
  if (copy.arguments !== undefined && typeof copy.arguments !== "string") {
    // A tool call's arguments in a public chat were written in reply to a
    // stranger: text, fenced, never a structure a reader acts on.
    copy.arguments = fence(JSON.stringify(copy.arguments));
  } else if (typeof copy.arguments === "string") {
    copy.arguments = fence(copy.arguments);
  }
  return copy;
}

/**
 * One message of a public chat as a reader gets it: its speaker in `speaker`,
 * its text fenced, and only the fields in `KEPT_FIELDS`.
 */
export function projectPublicChatMessage(message: unknown, sessionKey: string): unknown {
  return projectFencedMessage(message, sessionKey, publicChatMessageLabel(message, sessionKey), true);
}

/**
 * One stranger's message in an ordinary chat (an external sender on a channel
 * the operator's agent answers, review of A3, S2), the same way: `speaker` as
 * the caller decided it, its text fenced, only the platform's own fields kept.
 */
export function projectExternalSenderMessage(message: unknown, sessionKey: string, speaker: string): unknown {
  return projectFencedMessage(message, sessionKey, speaker, false);
}

function projectFencedMessage(message: unknown, sessionKey: string, speaker: string, publicChat: boolean): unknown {
  const record = historyRecord(message);
  if (!record) {
    return message;
  }
  const fence = (text: string) => fenceChatText(text, fenceFrom(speaker, sessionKey, publicChat));
  const kept: Record<string, unknown> = {};
  for (const field of KEPT_FIELDS) {
    if (record[field] !== undefined) {
      kept[field] = record[field];
    }
  }
  if (typeof kept.content === "string") {
    kept.content = fence(kept.content);
  } else if (Array.isArray(kept.content)) {
    kept.content = kept.content.map((block) => fenceBlock(block, fence));
  }
  if (typeof kept.text === "string") {
    kept.text = fence(kept.text);
  }
  kept.speaker = speaker;
  PROJECTED.add(kept);
  return kept;
}

/** The messages this module projected: only their `speaker` is the platform's word. */
const PROJECTED = new WeakSet<object>();

/**
 * The speaker a projection here stamped, for the chat format's header;
 * undefined for any message this module did not make, whatever fields it has.
 */
export function projectedSpeaker(message: unknown): string | undefined {
  if (!message || typeof message !== "object" || !PROJECTED.has(message)) {
    return undefined;
  }
  const speaker = historyRecord(message)?.speaker;
  return typeof speaker === "string" ? speaker : undefined;
}

/** A summary row of a public chat: its speaker named, its excerpt fenced. */
export function fencePublicChatSummaryRow<T extends { excerpt: string }>(
  row: T,
  message: unknown,
  sessionKey: string,
): T & { speaker: string } {
  const speaker = publicChatMessageLabel(message, sessionKey);
  return { ...row, speaker, excerpt: fenceChatText(row.excerpt, fenceFrom(speaker, sessionKey)) };
}

/** A summary row of an external sender's message in an ordinary chat: named, its excerpt fenced. */
export function fenceExternalSenderSummaryRow<T extends { excerpt: string }>(
  row: T,
  speaker: string,
  sessionKey: string,
): T & { speaker: string } {
  return { ...row, speaker, excerpt: fenceChatText(row.excerpt, fenceFrom(speaker, sessionKey, false)) };
}

/** An external sender's text in an ordinary chat, fenced, said to be from `speaker`. */
export function fenceExternalSenderText(text: string, speaker: string, sessionKey: string): string {
  return fenceChatText(text, fenceFrom(speaker, sessionKey, false));
}

/** One piece of a public chat's text, fenced, said to be from `speaker`. */
export function fencePublicChatText(text: string, speaker: string, sessionKey: string): string {
  return fenceChatText(text, fenceFrom(speaker, sessionKey));
}

/** A compaction report of a public chat: an account of strangers' words, fenced. */
export function fencePublicChatReportText(report: string, sessionKey: string): string {
  return fenceChatText(report, fenceFrom("compaction summary", sessionKey));
}

/** A visitor-shaped string on a public chat's list row (its title, a sender's name), fenced. */
export function fencePublicChatListField(value: string, field: string, sessionKey: string): string {
  return fenceChatText(value, fenceFrom(`chat ${field}`, sessionKey));
}

/** What a payload carrying a public chat says about it, once. */
export function publicChatMarker(sessionKey: string): { agentId: string; notice: string } {
  return { agentId: resolveAgentIdFromSessionKey(sessionKey), notice: UNTRUSTED_CHAT_NOTICE };
}

/** The line a text payload opens with for a public chat. */
export function publicChatHeaderLine(sessionKey: string): string {
  return `Public chat of sandboxed agent ${resolveAgentIdFromSessionKey(sessionKey)}: every message is fenced. ${UNTRUSTED_CHAT_NOTICE}`;
}
