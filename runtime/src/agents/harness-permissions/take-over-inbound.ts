import { readSessionMessagesAsync } from "../../gateway/session-utils.fs.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";

/** How many of the sending chat's latest user messages the take-over's copy check reads. */
const RECENT_INBOUND = 3;

function textField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function textOf(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((part) =>
      part && typeof part === "object" && (part as { type?: unknown }).type === "text"
        ? textField((part as { text?: unknown }).text)
        : "",
    )
    .join(" ");
}

/**
 * The latest user messages of a session, newest last: the message that woke the turn and the two before it, which
 * the take-over's copy check compares a brief with (`take-over.ts`). Read only when an agent confirms a take-over.
 * Unreadable, it is none, and the check passes: the token, the reason and the log still hold.
 */
export async function readRecentInboundTexts(sessionKey: string): Promise<string[]> {
  try {
    const loaded = loadSessionEntry(sessionKey);
    const sessionId = loaded.entry?.sessionId;
    if (!sessionId) {
      return [];
    }
    const messages = await readSessionMessagesAsync(sessionId, loaded.storePath, loaded.entry?.sessionFile);
    const users = messages
      .filter((message) => (message as { role?: unknown } | undefined)?.role === "user")
      .map((message) => textOf((message as { content?: unknown }).content));
    return users.slice(-RECENT_INBOUND);
  } catch {
    return [];
  }
}
