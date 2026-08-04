import { prioritizeSessionLocator } from "../chat-history-index.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateSessionsMessagesOpenParams,
} from "../protocol/index.js";
import { loadSessionEntry } from "../session-utils.js";
import { readChatHistoryPage } from "./chat-history-page.js";
import { resolveChatActivitySnapshot } from "./chat.js";
import type { GatewayRequestHandlers } from "./types.js";

type SessionsMessagesOpenParams = {
  key: string;
  limit?: number;
};

/** Byte budget for the history page shipped inside the open response.
 *  `limit` alone bounds the message count, not the frame: a heavy session
 *  turned the documented 175-message scroll buffer into a ~280KB single frame
 *  on every chat open. The backward read fills newest-first and stops here, so
 *  the newest messages always survive and the dropped older ones come back
 *  through the existing load-older path (`hasMore` is set from the same
 *  budget). */
export const CHAT_OPEN_MAX_HISTORY_BYTES = 100 * 1024;

export const sessionMessagesOpenHandlers: GatewayRequestHandlers = {
  "sessions.messages.open": async ({ params, client, context, respond }) => {
    if (!validateSessionsMessagesOpenParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid sessions.messages.open params: ${formatValidationErrors(
            validateSessionsMessagesOpenParams.errors,
          )}`,
        ),
      );
      return;
    }

    const { key, limit } = params as SessionsMessagesOpenParams;
    const connId = client?.connId?.trim();
    if (!connId) {
      respond(true, { subscribed: false, key }, undefined);
      return;
    }

    const { canonicalKey } = loadSessionEntry(key);
    const added = context.subscribeSessionMessageEvents(connId, canonicalKey);
    prioritizeSessionLocator(canonicalKey, "watched");
    let historyResult: ReturnType<typeof readChatHistoryPage>;
    try {
      historyResult = readChatHistoryPage({
        sessionKey: canonicalKey,
        maxBytes: CHAT_OPEN_MAX_HISTORY_BYTES,
        ...(limit !== undefined ? { limit } : {}),
      });
    } catch (error) {
      if (added) {
        context.unsubscribeSessionMessageEvents(connId, canonicalKey);
      }
      throw error;
    }
    if (!historyResult.ok) {
      if (added) {
        context.unsubscribeSessionMessageEvents(connId, canonicalKey);
      }
      respond(false, undefined, historyResult.error);
      return;
    }

    let activity: Awaited<ReturnType<typeof resolveChatActivitySnapshot>> | null = null;
    try {
      activity = await resolveChatActivitySnapshot(canonicalKey, context);
    } catch {
      // History and the live subscription are sufficient to open the chat.
    }

    const history = historyResult.payload;
    respond(
      true,
      {
        subscribed: true,
        key: canonicalKey,
        history,
        activity,
        watermark: {
          sessionId: history.sessionId,
          lineage: history.lineage,
          latestSeq: history.latestSeq,
          totalCount: history.totalCount,
          throughSeq: history.throughSeq,
          rev: history.rev,
          ...(history.easySessionVersion !== undefined
            ? { easySessionVersion: history.easySessionVersion }
            : {}),
        },
      },
      undefined,
    );
  },
};
