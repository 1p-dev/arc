/**
 * What a chat is about, in the words a title can be made from.
 *
 * Every rule here was the browser's until 2026-09-17 (`ui/src/hooks/useAutoTitle.ts`),
 * and they are ported rather than redesigned: they were tuned against real
 * chats, and two of them exist because of a specific bug. Nothing in this file
 * touches the disk or the network, so the whole eligibility table is testable
 * without a transcript, a model or a gateway.
 *
 * The rules, and why each one is here:
 *
 *   - Title from the CONVERSATION, not the opener. A greeting makes a greeting-
 *     shaped title, so the chat must hold `MIN_WORDS_BEFORE_TITLE` words of real
 *     user and assistant text first. A short question with a long answer crosses
 *     that inside the first turn; a thin back-and-forth waits.
 *   - Aggregate ALL assistant text rather than pairing each user turn with the
 *     message after it. In a tool-heavy turn the message after the user is a
 *     text-less tool call, and pairing concluded "the agent has not replied" and
 *     never titled (2026-07-01, engram/events/2026/07/01-auto-titler-robust-trigger-and-idempotency.md).
 *   - Runtime bookkeeping is not conversation. `[[oc:*]]` and `[[e:*]]`
 *     envelopes and typed system entries are excluded by the same classifier the
 *     chat catalogue uses, so "has a person said anything" has one answer here.
 *   - An attachment-only message describes itself by its filenames. Attachments
 *     travel as workspace references, so a photo send routinely carries no prose
 *     at all, and without this the titler sees an empty string.
 */

import { LEGACY_TRANSCRIPT_KEYS } from "../../canon/legacy-names.js";
import { detectPromptSource } from "../../routing/prompt-source.js";
import {
  type ChatAttachmentManifestRef,
  extractAttachmentManifestFromText,
} from "../../sessions/chat-attachment-manifest-codec.js";
import { isExternalUserConversationalMessage, readMessageTextContent } from "../../sessions/external-user-input.js";
import type { SessionTitleSource } from "../../sessions/session-title-authority.js";

/** Max chars of user + assistant text to include in the title prompt. */
export const CONTEXT_MAX = 1200;

/**
 * How many words the conversation must contain -- the user's turns plus the
 * agent's replies -- before a brand-new chat is auto-titled.
 */
export const MIN_WORDS_BEFORE_TITLE = 100;

/** The longest title this writes. A name, not a sentence. */
export const TITLE_MAX_CHARS = 64;

/** How many attachment filenames to name before summarizing the rest. */
const TITLE_ATTACHMENT_NAMES_MAX = 3;

/** The instruction sent to the model, verbatim from the browser titler. */
export const AUTO_TITLE_PROMPT = [
  "Generate a short title for this conversation: aim for 2 to 5 words, never more than 6.",
  'Name the topic, not the request: no openers such as "Help with" or "Question about".',
  "Reply with ONLY the title text, nothing else. No quotes, no punctuation at the end.",
].join("\n");

export type AutoTitleRole = "user" | "assistant";

/** One conversational message, already reduced to the words a title can use. */
export type AutoTitleMessage = {
  role: AutoTitleRole;
  text: string;
};

export type AutoTitleConversation = {
  /** User/Assistant transcript for the title prompt, capped at CONTEXT_MAX. */
  prompt: string;
  /** Total words across all real user + assistant text (untruncated). */
  words: number;
  /** Whether the agent has produced at least one real text reply yet. */
  hasAssistantReply: boolean;
  /** Whether a person has said anything at all. */
  hasUserMessage: boolean;
};

/**
 * Describe attachments in words a title generator can use. An attachment-only
 * message has no prose of its own, so without this the titler sees an empty
 * string and the chat never gets a usable title.
 */
export function describeAttachments(refs: ReadonlyArray<{ fileName?: string }>): string {
  if (refs.length === 0) {
    return "";
  }
  const names = refs.map((ref) => ref.fileName?.trim()).filter((name): name is string => Boolean(name));
  if (names.length === 0) {
    return refs.length === 1 ? "Shared an attachment" : `Shared ${refs.length} attachments`;
  }
  const shown = names.slice(0, TITLE_ATTACHMENT_NAMES_MAX).join(", ");
  const remaining = names.length - Math.min(names.length, TITLE_ATTACHMENT_NAMES_MAX);
  const suffix = remaining > 0 ? ` and ${remaining} more` : "";
  return `Shared ${names.length === 1 ? "a file" : `${names.length} files`}: ${shown}${suffix}`;
}

/**
 * The prose of one message, with the attachment manifest resolved.
 *
 * The `<chat-attachments>` manifest lives inside the message text, so it must be
 * stripped or the title becomes raw JSON.
 */
export function autoTitleMessageText(content: unknown): string {
  const raw = readMessageTextContent(content);
  if (!raw) {
    return "";
  }
  const { text, attachments } = extractAttachmentManifestFromText(raw);
  const spoken = text.trim();
  if (spoken) {
    return spoken;
  }
  return describeAttachments(attachments as ReadonlyArray<ChatAttachmentManifestRef>);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * Reduce one persisted transcript message to a conversational message, or
 * undefined when it is not one.
 *
 * User rows go through the catalogue's own classifier, so a synthetic envelope,
 * a typed system entry and a tool result are excluded by the same rule that
 * decides whether a chat has been spoken in anywhere else. Assistant rows need
 * only text: a tool-only turn carries none, which is exactly what keeps the word
 * count and the "has the agent replied" check honest through a tool-heavy turn.
 */
export function toAutoTitleMessage(message: unknown): AutoTitleMessage | undefined {
  const record = asRecord(message);
  if (!record) {
    return undefined;
  }
  if (record.role === "user") {
    if (!isExternalUserConversationalMessage(record)) {
      return undefined;
    }
    const text = autoTitleMessageText(record.content).trim();
    return text ? { role: "user", text } : undefined;
  }
  if (record.role !== "assistant" || asRecord(record.playerOneSystem ?? record[LEGACY_TRANSCRIPT_KEYS.system])) {
    return undefined;
  }
  const text = autoTitleMessageText(record.content).trim();
  return text ? { role: "assistant", text } : undefined;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}...`;
}

/** Word count of a text blob (whitespace-delimited tokens). */
function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

/**
 * Walk the messages from the first user turn, collecting user turns and
 * assistant replies in order.
 *
 * Starting at the first user message drops any pre-user assistant text (a voice
 * warm-up readiness line, for instance). The word count is over the full text;
 * the prompt is capped at CONTEXT_MAX chars to stay cheap.
 */
export function gatherAutoTitleConversation(messages: readonly AutoTitleMessage[]): AutoTitleConversation {
  const firstUserIdx = messages.findIndex((message) => message.role === "user");
  if (firstUserIdx < 0) {
    return { prompt: "", words: 0, hasAssistantReply: false, hasUserMessage: false };
  }

  const blocks: string[] = [];
  let used = 0;
  let words = 0;
  let hasAssistantReply = false;

  for (let i = firstUserIdx; i < messages.length; i++) {
    const message = messages[i];
    const text = message.text.trim();
    if (!text) {
      continue;
    }
    words += countWords(text);
    if (message.role === "assistant") {
      hasAssistantReply = true;
    }
    if (used < CONTEXT_MAX) {
      const capped = truncate(text, CONTEXT_MAX - used);
      blocks.push(`${message.role === "user" ? "User" : "Assistant"}:\n${capped}`);
      used += capped.length;
    }
  }

  return { prompt: blocks.join("\n\n"), words, hasAssistantReply, hasUserMessage: true };
}

/** Whether a gathered conversation has enough substance to summarize. */
export function isConversationTitleable(conversation: AutoTitleConversation): boolean {
  return (
    conversation.hasUserMessage &&
    conversation.hasAssistantReply &&
    conversation.words >= MIN_WORDS_BEFORE_TITLE &&
    conversation.prompt.length > 0
  );
}

/**
 * Positive eligibility: title ONLY a chat with no title, or one whose title is
 * positively machine-authored.
 *
 * A user rename (`user`), a prior LLM title or a spawner's name for a helper
 * (`auto`) and -- crucially -- any legacy title with NULL provenance, named
 * before markers existed, are all ineligible. The authority enforces the same
 * rule on write (`dbSetTitle`); this is here so an ineligible chat costs no
 * model call rather than a refused one.
 */
export function isTitleEligibleForAutoTitle(
  current: { title?: string | null; titleSource?: SessionTitleSource | null } | null | undefined,
): boolean {
  if (!current) {
    return true;
  }
  if (!current.title?.trim()) {
    return true;
  }
  return current.titleSource === "derived" || current.titleSource === "system";
}

/**
 * Which chats get titled: the ones the operator opens.
 *
 * `webchat` is the `:aa:` key the chat UI mints and `voice` is a live call;
 * every other prompt source is infrastructure or a surface with its own name.
 * That excludes internal passthrough relays, scheduled and flow runs, spawned
 * helpers (which their spawner already names, source `auto`, at
 * `sessions/spawn-chat-identity.ts`) and every messaging channel, whose sessions
 * are titled from their channel metadata. The operator's own passthrough chat
 * carries the `:aa:` scope and IS titled, exactly as it was from the browser.
 */
export function isAutoTitleScope(sessionKey: string): boolean {
  const source = detectPromptSource(sessionKey);
  return source === "webchat" || source === "voice";
}

/** Strip the model's quotes and cap the length. */
export function cleanAutoTitle(raw: string): string | null {
  const unquoted = raw
    .trim()
    .replace(/^["']|["']$/g, "")
    .trim();
  if (!unquoted) {
    return null;
  }
  return unquoted.length > TITLE_MAX_CHARS ? unquoted.slice(0, TITLE_MAX_CHARS).trim() : unquoted;
}
