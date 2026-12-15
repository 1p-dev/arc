/**
 * One transcript message, recorded in the chat catalogue.
 *
 * THE ONE WAY A MESSAGE REACHES THE SIDEBAR. A chat's `session_index` row holds
 * what the sidebar lists by: `messageCount` (the list hides a chat below one),
 * the preview (`lastText`, `lastTextAt`), the unread count and the first
 * derived title. For a local agent's chat all of that is set here, from the
 * `before_message_write` hook the runner's guarded session manager fires on
 * every row it writes (`session-index-hooks.ts`).
 *
 * A ROW NO RUN WROTE MUST COME HERE TOO. A chat with an agent another
 * installation shares (`a2a/conversation/`) has no local run: the operator's
 * words are appended by the outbound path and the remote agent's answer is
 * projected in by the ingress. Both rows were in the transcript and neither
 * reached the catalogue, so every such chat sat at `messageCount 0` with no
 * preview and no title, and the sidebar never showed it (2026-09-23). Those
 * writers call this function with the row they wrote, so an imported agent's
 * chat is counted, previewed, titled and marked unread by exactly the rules a
 * local agent's chat is.
 *
 * WHAT IS NOT COUNTED IS THE SAME TOO. A typed system entry written through
 * `gateway/system-entry.ts` never reaches this in any chat, and a runtime
 * system entry that does (internal provenance) bumps the count without
 * becoming the preview or the title. Nothing here knows which kind of chat it
 * is looking at.
 *
 * Best-effort, like the hook it was lifted from: a failure is logged and
 * swallowed, so the catalogue can never fail the write it describes.
 */

import { sessionIndexOnMessage } from "../chat-catalog/session-index.js";
import { emitSessionIndexUpdated } from "../infra/domain-events/publishers.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { previewTextWithoutForgedMarkers } from "../ui-cards/compose.js";
import { setAuthoritativeSessionTitle } from "./session-title-authority.js";
import { hasReadingSurface } from "./surface-presence.js";
import { isUnreadEligibleSession } from "./unread-eligibility.js";

export type SessionIndexMessageLogger = { warn: (message: string) => void };

/** The readable text of a transcript message: a string, or its text parts joined. */
function messageText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .filter(
      (part): part is { type: "text"; text: string } =>
        Boolean(part) &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string",
    )
    .map((part) => part.text)
    .join("\n");
}

/**
 * Record one message that has been, or is about to be, written to a chat's
 * transcript. `source` names the writer in the log line, and nothing else.
 */
export function indexTranscriptMessage(params: {
  sessionKey: string;
  agentId?: string;
  message: unknown;
  logger: SessionIndexMessageLogger;
  source: string;
}): void {
  const { sessionKey, agentId, logger, source } = params;
  if (!sessionKey || !params.message || typeof params.message !== "object") {
    return;
  }
  const msg = params.message as { role?: unknown; content?: unknown; provenance?: { kind?: unknown } };
  const role = typeof msg.role === "string" ? msg.role : undefined;
  // The chat lists draw a card's answer from its marker: it survives only on the runtime's stamped answer row.
  const text = previewTextWithoutForgedMarkers(params.message, messageText(msg.content));
  if (!text.trim()) {
    return;
  }
  // Runtime system entries (call started/ended, errors, notices) are stored
  // as user-role messages with internal_system provenance -- bookkeeping,
  // not conversation, so they must not drive titles or previews.
  const internal = msg.provenance?.kind === "internal_system";
  try {
    // An assistant reply makes an unattended operator chat unread; worker and
    // non-chat sessions stay read. Presence is an in-memory point lookup; the
    // decision is folded into the existing session-index UPDATE, so this adds
    // no database call to the turn path.
    const unread =
      role === "assistant" && isUnreadEligibleSession({ sessionKey }) ? !hasReadingSurface(sessionKey) : undefined;
    const { titleCandidate, leadKey, rootKey } = sessionIndexOnMessage({
      sessionKey,
      text,
      role,
      agentId,
      internal,
      unread,
    });
    // Lineage on the event, as on session_start: it is what lets the team
    // view ignore every unrelated chat's messages and still catch a helper
    // spawned for the open chat before its first answer.
    emitSessionIndexUpdated(sessionKey, { action: "message", agentId, leadKey, rootKey });
    if (titleCandidate) {
      // The hook this serves is sync-only. The title store serialises writes
      // independently, so contain this best-effort async projection here.
      void setAuthoritativeSessionTitle({
        sessionKey,
        agentId,
        title: titleCandidate,
        source: "derived",
      }).catch((err: unknown) => {
        logger.warn(`session-index: ${source} title update failed: ${textFromUnknown(err)}`);
      });
    }
  } catch (err) {
    logger.warn(`session-index: ${source} failed: ${textFromUnknown(err)}`);
  }
}
