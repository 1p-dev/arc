import { isImportedAgentId } from "../agents/policy/imported-agents.js";
import {
  LEGACY_TRANSCRIPT_KEYS,
  LEGACY_TRANSCRIPT_ONLY_MODELS,
  LEGACY_TRANSCRIPT_ONLY_PROVIDER,
} from "../canon/legacy-names.js";
import { stripAttachmentManifest } from "../chat-catalog/session-index.js";
import { markdownToIR } from "../markdown/ir.js";
import { isScheduledTaskPost } from "../sessions/scheduled-task-post.js";
import { isTeamChatDisplayMessage, type VisibleIndexMessageDecision } from "../sessions/unread-visible-text.js";
import { withoutControlOrInvisibleCharacters } from "../shared/text/control-characters.js";
import { truncateUtf16Safe } from "../utils.js";

/**
 * What the second line of a chat's row may say: the start of the last reply of
 * the chat's own agent. One rule for the live write, for the fill of older
 * chats and for the re-read after an edit, so they cannot disagree.
 */

export const LAST_REPLY_MAX_CHARS = 160;
/** How much of a reply is parsed for its first line; replies can be very long, and this runs as each is written. */
const PARSED_CHARS = 2_000;

/** Providers stamped on assistant rows the runtime wrote itself, and the models that mark them. */
const TRANSCRIPT_ONLY_PROVIDERS: ReadonlySet<unknown> = new Set(["player-one", LEGACY_TRANSCRIPT_ONLY_PROVIDER]);
const TRANSCRIPT_ONLY_MODELS: ReadonlySet<unknown> = new Set(LEGACY_TRANSCRIPT_ONLY_MODELS);
const DELIVERY_MIRROR_MODEL = "delivery-mirror";
/** How the key of a reply that came from another installation starts (`a2aCorrelationKey`). */
const REMOTE_REPLY_KEY_PREFIX = "a2a:";

type Row = Record<string, unknown>;

/**
 * Did the chat's own agent say this? An assistant row can also be a command's
 * answer, a copy of what was sent to a channel, a scheduled task's post, the
 * live voice model's words, a reply imported from another product, or a row a
 * client appended, which names no provider. Two rows the runtime writes are the
 * agent's: the part of a reply that was there when it was stopped, and the
 * answer of an agent that runs on another installation.
 */
function isOwnAgentsRow(row: Row, agentId: string): boolean {
  if (!row.provider || row.importedFrom || isScheduledTaskPost(row) || row.remoteLiveVoice) {
    return false;
  }
  if (!TRANSCRIPT_ONLY_PROVIDERS.has(row.provider) || !TRANSCRIPT_ONLY_MODELS.has(row.model)) {
    return true;
  }
  if (row.model === DELIVERY_MIRROR_MODEL) {
    return false;
  }
  if (row.playerOneAbort ?? row[LEGACY_TRANSCRIPT_KEYS.abort]) {
    return true;
  }
  const key = row.idempotencyKey;
  return typeof key === "string" && key.startsWith(REMOTE_REPLY_KEY_PREFIX) && isImportedAgentId(agentId);
}

/** The text with the ranges of its code blocks taken out. */
function withoutCodeBlocks(ir: ReturnType<typeof markdownToIR>): string {
  let out = "";
  let from = 0;
  for (const span of ir.styles.filter((style) => style.style === "code_block")) {
    out += `${ir.text.slice(from, span.start)}\n`;
    from = Math.max(from, span.end);
  }
  return out + ir.text.slice(from);
}

function firstLineOf(text: string): string {
  for (const raw of text.split("\n")) {
    // A bullet or a table's bars are marks too; a line of nothing else is no words.
    const bare = raw.trim().replace(/^•\s*/, "");
    const words = bare.startsWith("|") ? bare.replaceAll("|", " ") : bare;
    const line = withoutControlOrInvisibleCharacters(words.replace(/\s+/g, " ")).trim();
    if (/[\p{L}\p{N}\p{S}]/u.test(line) && !/^[─\-=:\s]+$/u.test(line)) {
      return line;
    }
  }
  return "";
}

/** The first line of a reply in plain words: no formatting marks, link addresses or code blocks. */
export function replyLine(markdown: string): string {
  // Files travel in the text as a manifest, which nobody is meant to read; cut off midway it could not be told apart.
  const words = stripAttachmentManifest(markdown);
  const ir = markdownToIR(truncateUtf16Safe(words, PARSED_CHARS), { linkify: false });
  // A reply that is nothing but code still says something: its first line.
  const line = firstLineOf(withoutCodeBlocks(ir)) || firstLineOf(ir.text);
  return truncateUtf16Safe(line, LAST_REPLY_MAX_CHARS).trimEnd();
}

/**
 * The line this transcript message gives its chat's row, or null when it gives
 * none and the row keeps what it has. `visibility` is the shared answer to
 * "would the person see this" (`sessions/unread-visible-text.ts`), which has
 * already dropped silent replies, system lines and hidden rows.
 */
export function lastReplyLineOf(params: {
  message: unknown;
  agentId: string;
  visibility: VisibleIndexMessageDecision;
}): string | null {
  const { message, visibility } = params;
  if (!message || typeof message !== "object" || (message as Row).role !== "assistant") {
    return null;
  }
  if (visibility.hidden || !visibility.visibleText) {
    return null;
  }
  // A message between agents is never the reply, whether or not this chat shows them.
  if (isTeamChatDisplayMessage(message, visibility.rawText) || !isOwnAgentsRow(message as Row, params.agentId)) {
    return null;
  }
  return replyLine(visibility.visibleText) || null;
}
