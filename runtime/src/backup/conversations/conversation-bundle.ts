// The parts of an imported chat's bundle that are decided from the conversation
// alone: its title, its catalogue row and the names its files are stored under.
// Pure.

import type { ConversationFile } from "./conversation-file.js";
import type { ConversationTranscript } from "./conversation-transcript.js";

const TITLE_MAX = 80;
const PREVIEW_MAX = 160;
const STORED_NAME_MAX = 120;

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/**
 * The chat's title. The source's own title is the one the person knows, so it
 * is kept as theirs (`user`, which no machine writer replaces); without one the
 * first thing they said stands in, as a title the auto-titler may improve.
 */
export function conversationTitle(conversation: ConversationFile): { text: string; source: "user" | "derived" } {
  const own = conversation.title?.trim();
  if (own) {
    return { text: oneLine(own, TITLE_MAX), source: "user" };
  }
  const first = conversation.messages.find((message) => message.role === "user" && message.text.trim());
  return { text: first ? oneLine(first.text, TITLE_MAX) : `${conversation.source} chat`, source: "derived" };
}

/** The catalogue row's portable fields: when the chat ran, so it sorts where it happened, and its previews. */
export function conversationCatalogue(
  conversation: ConversationFile,
  transcript: Pick<ConversationTranscript, "startedAt" | "endedAt">,
): Record<string, unknown> {
  const said = conversation.messages.filter((message) => message.text.trim());
  const first = said.find((message) => message.role === "user") ?? said[0];
  const last = said[said.length - 1];
  const startedAt = new Date(transcript.startedAt).toISOString();
  const endedAt = new Date(transcript.endedAt).toISOString();
  return {
    kind: "chat",
    createdAt: startedAt,
    updatedAt: endedAt,
    messageCount: conversation.messages.length,
    ...(first ? { firstText: oneLine(first.text, PREVIEW_MAX), firstTextAt: startedAt } : {}),
    ...(last ? { lastText: oneLine(last.text, PREVIEW_MAX), lastTextAt: endedAt } : {}),
  };
}

/**
 * A file name safe to store in a workspace: its last segment only, with
 * anything but letters, digits, dot, dash, underscore and space replaced, no
 * leading dot (so `.env` cannot be planted under a protected name), and short.
 */
export function storedFileName(name: string): string {
  const last = name.split(/[\\/]/).pop() ?? "";
  const cleaned = last
    .normalize("NFC")
    .replace(/[^\p{L}\p{N}._ -]/gu, "_")
    .replace(/^[.\s]+/, "_")
    .trim();
  const short = cleaned.length > STORED_NAME_MAX ? cleaned.slice(cleaned.length - STORED_NAME_MAX) : cleaned;
  return short || "file";
}
