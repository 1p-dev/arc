/**
 * Read one pointed inbox-thread turn through the chat's own paged history reader.
 *
 * WHY. `operator.inboxThread` and an inbox reply both read the turns an entry's
 * thread points at. They used to load the whole transcript per pointer, decode it
 * into one string and parse every line, then keep one turn. On mai a 215 MB chat
 * made that a ~430 MB string per pointer and took the gateway past its 2 GB heap
 * limit (16 Dec 2026).
 *
 * WHAT. The chat already pages its history through the byte-offset index
 * (`chat-history-index.ts`), so the thread asks it for one page starting at the
 * pointed operator turn (`aroundClientMessageId`, no earlier than the pointer's
 * time), bounded by rows and bytes, and keeps that turn. On a warm index this
 * reads the turn's rows and nothing else. A cold index is built the way opening
 * the chat builds it: one streaming pass, never the file as one string.
 *
 * Whatever the bounds cut off, the call still answers: with what it found and a
 * "too long to show" note instead of the rest. Concurrent reads of the same
 * pointer share one read.
 */

import type { InboxThreadMessage, InboxThreadPointer } from "../channels/operator/inbox-conversation-contract.js";
import {
  extractPointedTurnMessages,
  findPointedTurn,
  isNextTurnBoundary,
  type RawTranscriptMessage,
} from "../channels/operator/inbox-thread.js";
import type { HistoryPage } from "./chat-history-index.js";

/** Rows one pointed turn may span (its operator line, the agent's steps and replies). */
export const INBOX_THREAD_TURN_MAX_ROWS = 200;
/** Bytes one pointed turn's page may carry, under the chat's own per-page ceiling. */
export const INBOX_THREAD_TURN_MAX_BYTES = 512 * 1024;
/** How far before the pointer's time the operator line may be stamped (the pointer is minted just before it). */
export const INBOX_THREAD_POINTER_SKEW_MS = 1000;
/** Shown in place of what a bound cut off. */
export const INBOX_THREAD_TOO_LONG_TEXT = "Thread too long to show here. Open the chat to read the rest of this turn.";

/** The page options this reader asks the history reader for. */
export type PointedTurnPageRequest = {
  aroundClientMessageId: string;
  notBeforeTs: number;
  limit: number;
  maxBytes: number;
};

/**
 * One page read for a pointed turn: from the session's current transcript, or from one archived transcript of an
 * earlier generation. `undefined` when that source has no transcript to read.
 */
export type PointedTurnPageSource = (request: PointedTurnPageRequest) => Promise<PointedTurnPage | undefined>;

/** The part of a history page (`HistoryPage`, or the `chat.history.page` payload) this reader uses. */
export type PointedTurnPage = Pick<HistoryPage, "messages" | "throughSeq" | "latestSeq" | "resolution">;

function withTooLongNote(messages: InboxThreadMessage[], pointer: InboxThreadPointer): InboxThreadMessage[] {
  const note = { type: "text" as const, text: INBOX_THREAD_TOO_LONG_TEXT };
  const last = messages.at(-1);
  if (last?.role === "agent") {
    return [...messages.slice(0, -1), { ...last, parts: [...last.parts, note] }];
  }
  return [
    ...messages,
    { id: `${pointer.runId}:agent`, role: "agent", at: pointer.at, runId: pointer.runId, parts: [note] },
  ];
}

/**
 * Read one pointed turn from the first source that holds it (the current transcript first, then archived
 * generations). A source that throws is skipped, so the call never fails for a transcript it cannot read.
 */
export async function readPointedInboxTurn(params: {
  pointer: InboxThreadPointer;
  sources: readonly PointedTurnPageSource[];
  warn?: (message: string) => void;
}): Promise<InboxThreadMessage[]> {
  const { pointer } = params;
  const clientMessageId = pointer.userMessageId.trim();
  if (!clientMessageId) {
    return [];
  }
  const at = Date.parse(pointer.at);
  const request: PointedTurnPageRequest = {
    aroundClientMessageId: clientMessageId,
    notBeforeTs: Number.isFinite(at) ? Math.max(0, at - INBOX_THREAD_POINTER_SKEW_MS) : 0,
    limit: INBOX_THREAD_TURN_MAX_ROWS,
    maxBytes: INBOX_THREAD_TURN_MAX_BYTES,
  };
  let windowFull = false;
  for (const source of params.sources) {
    let page: PointedTurnPage | undefined;
    try {
      page = await source(request);
    } catch (err) {
      params.warn?.(
        `inbox thread page read failed for ${pointer.runId}: ${err instanceof Error ? err.message : typeof err}`,
      );
      continue;
    }
    if (!page) {
      continue;
    }
    if (page.messages.length === 0) {
      if (page.resolution?.state === "gone" && page.resolution.reason === "client_message_window_full") {
        windowFull = true;
      }
      continue;
    }
    const messages = page.messages as RawTranscriptMessage[];
    // The turn is whole when the page reached the next turn, or the end of the transcript. The turn's own rows (its
    // context copy, the agent's mirrored teammate sends, notices steered into it) are no next turn.
    const pointed = findPointedTurn(pointer, messages);
    const after = pointed ? messages.slice(pointed.index + 1) : messages.slice(1);
    const complete = after.some((msg) => isNextTurnBoundary(msg, pointed?.scope)) || page.throughSeq >= page.latestSeq;
    const extracted = extractPointedTurnMessages({ pointer, transcriptMessages: messages });
    return complete ? extracted : withTooLongNote(extracted, pointer);
  }
  return windowFull ? withTooLongNote([], pointer) : [];
}

const inFlight = new Map<string, Promise<InboxThreadMessage[]>>();

/** Run `read` for `pointer`, sharing one read between concurrent calls for the same pointer. */
export function readPointedInboxTurnShared(
  pointer: InboxThreadPointer,
  read: () => Promise<InboxThreadMessage[]>,
): Promise<InboxThreadMessage[]> {
  const key = JSON.stringify([pointer.sessionKey, pointer.sessionId, pointer.runId, pointer.userMessageId, pointer.at]);
  const pending = inFlight.get(key);
  if (pending) {
    return pending;
  }
  const started = read().finally(() => {
    inFlight.delete(key);
  });
  inFlight.set(key, started);
  return started;
}
