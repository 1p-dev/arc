/**
 * What is said when the session-input queue gives up on delivering an Inbox
 * reply or answer to a chat (`gateway.ts` `appendFailureNotice`): the words or
 * choice stay visible to the owner in that chat instead of vanishing when the
 * queued row is deleted, and `cardOnly: true` keeps them owner-only and out of
 * model context.
 */

import { extractAttachmentManifestFromText } from "../../sessions/chat-attachment-manifest-codec.js";
import type { QueuedSessionInput } from "./types.js";

const OPERATOR_REQUEST_ENTRY_TYPE = "operator-request";

export type InboxFailureNoticeKind = "reply" | "answer";

export type InboxFailureNotice = {
  kind: InboxFailureNoticeKind;
  text: string;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function collectFileNames(values: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const name = nonEmptyString(value);
    if (!name || seen.has(name)) {
      continue;
    }
    seen.add(name);
    out.push(name);
  }
  return out;
}

function readAttachmentNamesFromData(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return collectFileNames(value.map((entry) => (isPlainObject(entry) ? entry.fileName : undefined)));
}

function formatReplyNoticeText(words: string | undefined, fileNames: readonly string[], uncertain = false): string {
  const lead = uncertain
    ? "Arc couldn't check whether your reply from the Inbox reached this chat, so it wasn't sent again. If it isn't above, send it here."
    : "Your reply from the Inbox couldn't be delivered to this chat.";
  const sections = [lead];
  if (words) {
    sections.push(words);
  }
  if (fileNames.length > 0) {
    sections.push(`Attached: ${fileNames.join(", ")}`);
  }
  return sections.join("\n\n");
}

function formatAnswerNoticeText(question: string | undefined, answer: string | undefined, uncertain = false): string {
  const singleLineQuestion = question?.replace(/\s+/g, " ").trim();
  let lead: string;
  if (uncertain) {
    lead = singleLineQuestion
      ? `Arc couldn't check whether your answer to "${singleLineQuestion}" reached the agent, so it wasn't sent again. If the agent didn't get it, send it here.`
      : "Arc couldn't check whether your answer from the Inbox reached the agent, so it wasn't sent again. If the agent didn't get it, send it here.";
  } else {
    lead = singleLineQuestion
      ? `Your answer to "${singleLineQuestion}" didn't reach the agent.`
      : "Your answer from the Inbox didn't reach the agent.";
  }
  return answer ? `${lead}\n\nAnswer: ${answer}` : lead;
}

/** Whether a queued row is an Inbox reply or an Inbox answer, regardless of whether it stopped partway. */
export function inboxKindOf(item: QueuedSessionInput): InboxFailureNoticeKind | undefined {
  const input = item.payload.input;
  if (
    input.kind === "system" &&
    input.type === OPERATOR_REQUEST_ENTRY_TYPE &&
    isPlainObject(input.data) &&
    input.data.source === OPERATOR_REQUEST_ENTRY_TYPE
  ) {
    if (input.data.event === "reply") {
      return "reply";
    }
    if (input.data.event === "answered") {
      return "answer";
    }
    return undefined;
  }
  if (input.kind === "user" && nonEmptyString(input.inboxThread?.requestId)) {
    return "reply";
  }
  return undefined;
}

/**
 * When a dropped queue row is an Inbox reply (words-only, with files, or
 * relayed from a channel) or an Inbox answer (pressed choice or typed text),
 * return its notice kind and text. Returns `undefined` for all other inputs.
 */
export function inboxFailureNoticeOf(
  item: QueuedSessionInput,
  options?: { uncertain?: boolean },
): InboxFailureNotice | undefined {
  const uncertain = options?.uncertain === true;
  const input = item.payload.input;
  if (
    input.kind === "system" &&
    input.type === OPERATOR_REQUEST_ENTRY_TYPE &&
    isPlainObject(input.data) &&
    input.data.source === OPERATOR_REQUEST_ENTRY_TYPE
  ) {
    if (input.data.event === "reply") {
      const words = nonEmptyString(input.data.replyText);
      const fileNames = readAttachmentNamesFromData(input.data.attachments);
      return {
        kind: "reply",
        text: formatReplyNoticeText(words, fileNames, uncertain),
      };
    }
    if (input.data.event === "answered") {
      const question = nonEmptyString(input.data.questionText);
      const answer = nonEmptyString(input.data.answerText);
      return {
        kind: "answer",
        text: formatAnswerNoticeText(question, answer, uncertain),
      };
    }
    return undefined;
  }

  if (input.kind === "user" && nonEmptyString(input.inboxThread?.requestId)) {
    const extracted = extractAttachmentManifestFromText(input.text);
    const words = nonEmptyString(extracted.text);
    const fileNames = collectFileNames([
      ...extracted.attachments.map((entry) => entry.fileName),
      ...(input.attachments ?? []).map((entry) => entry.fileName),
    ]);
    return {
      kind: "reply",
      text: formatReplyNoticeText(words, fileNames, uncertain),
    };
  }

  return undefined;
}
