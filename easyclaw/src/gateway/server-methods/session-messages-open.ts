import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateSessionsMessagesOpenParams,
} from "../protocol/index.js";
import { prioritizeSessionLocator } from "../chat-history-index.js";
import { loadSessionEntry } from "../session-utils.js";
import { readChatHistoryPage } from "./chat-history-page.js";
import { resolveChatActivitySnapshot } from "./chat.js";
import type { GatewayRequestHandlers } from "./types.js";

type SessionsMessagesOpenParams = {
  key: string;
  limit?: number;
};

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
