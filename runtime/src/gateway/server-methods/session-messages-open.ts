import { createSubsystemLogger } from "../../logging/subsystem.js";
import { prioritizeSessionLocator } from "../chat-history-index.js";
import { readComposerQueueSnapshotForSession } from "../composer-queue-runtime.js";
import { damagedChatOf } from "../damaged-chat-refusal.js";
import { filterMessagesForClient, isOwnerVisibilityClient } from "../owner-failure-visibility.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateSessionsMessagesOpenParams,
} from "../protocol/index.js";
import { loadSessionEntry } from "../session-utils.js";
import { readChatHistoryPageAsync, type ChatHistoryPageReadResult } from "./chat-history-page.js";
import { isSessionWorkInFlight, resolveChatActivitySnapshot } from "./chat.js";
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
 *  budget). When the stop falls inside a turn, the read runs on to that
 *  turn's prompt within a small capped allowance (`readSeqRange` in
 *  chat-history-index.ts), so the window never opens on a reply whose prompt
 *  is missing. */
export const CHAT_OPEN_MAX_HISTORY_BYTES = 100 * 1024;

const log = createSubsystemLogger("gateway/chat-open");

/** A failure's code or class name, never its message, which can carry anything the failed read held. */
function errorKind(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  const kind = typeof code === "string" ? code : error instanceof Error ? error.name : typeof error;
  return /^[A-Za-z0-9_.-]{1,64}$/.test(kind) ? kind : "unknown";
}

export const sessionMessagesOpenHandlers: GatewayRequestHandlers = {
  "sessions.messages.open": async ({ params, client, context, respond }) => {
    if (!validateSessionsMessagesOpenParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid sessions.messages.open params: ${formatValidationErrors(validateSessionsMessagesOpenParams.errors)}`,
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

    const loaded = loadSessionEntry(key);
    const { canonicalKey } = loaded;
    const added = context.subscribeSessionMessageEvents(connId, canonicalKey);
    prioritizeSessionLocator(canonicalKey, "watched");
    let historyResult: ChatHistoryPageReadResult;
    try {
      historyResult = await readChatHistoryPageAsync({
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
      const reason = (
        historyResult.error as {
          details?: { reason?: unknown };
        }
      ).details?.reason;
      // Two ways a session can legitimately have no readable history yet, both
      // answered with the same empty pending snapshot: the client keys on the
      // flag, never on which reason produced it.
      //
      // 1. session_not_found -- the chat URL was opened before its first send
      //    created the session (webchat session keys are client-minted).
      //    Unconditional: with no session there is nothing that could be lost.
      // 2. transcript_not_found -- the session exists but its transcript file
      //    is not on disk yet, which is the state a brand-new chat is in until
      //    its first turn flushes. GATED on work actually being in flight,
      //    because the same reason code is also what a genuinely missing or
      //    unresolvable transcript produces; answering "pending" for that would
      //    turn a real fault into a silently empty chat. Idle session, or the
      //    activity read throws -> fall through to the loud error below.
      //
      // Either way the subscription is KEPT, which is the point: failing here
      // left the tab with no subscription and no retry, so a browser outbox row
      // could never observe its transcript echo -- it stuck in "delivering"
      // until the turn ended, and the tab spent that turn on the legacy
      // fallback path instead of this one.
      let sessionPending = reason === "session_not_found";
      if (!sessionPending && reason === "transcript_not_found") {
        try {
          sessionPending = await isSessionWorkInFlight(canonicalKey, context);
        } catch {
          // Fail closed: an unreadable activity snapshot must not buy leniency.
          sessionPending = false;
        }
      }
      if (sessionPending) {
        const settingsDamaged = damagedChatOf(loaded);
        respond(
          true,
          {
            subscribed: true,
            key: canonicalKey,
            sessionPending: true,
            ...(settingsDamaged ? { settingsDamaged } : {}),
            composerQueue: readComposerQueueSnapshotForSession(canonicalKey),
          },
          undefined,
        );
        return;
      }
      if (added) {
        context.unsubscribeSessionMessageEvents(connId, canonicalKey);
      }
      respond(false, undefined, historyResult.error);
      return;
    }

    let activity: Awaited<ReturnType<typeof resolveChatActivitySnapshot>> | null = null;
    try {
      activity = await resolveChatActivitySnapshot(canonicalKey, context, {
        ownerVisibility: isOwnerVisibilityClient(client),
      });
    } catch (error) {
      // History and the live subscription are sufficient to open the chat, but
      // the page then has no pin, effort or run state from this open, so say so.
      log.warn(`evt=chat-open-activity-unavailable session=${canonicalKey} error=${errorKind(error)}`);
    }

    const rawHistory = historyResult.payload;
    const filteredMessages = filterMessagesForClient(rawHistory.messages, client);
    const history =
      filteredMessages === rawHistory.messages ? rawHistory : { ...rawHistory, messages: filteredMessages };
    const composerQueue = readComposerQueueSnapshotForSession(canonicalKey);
    respond(
      true,
      {
        subscribed: true,
        key: canonicalKey,
        history,
        activity,
        composerQueue,
        watermark: {
          sessionId: history.sessionId,
          lineage: history.lineage,
          latestSeq: history.latestSeq,
          totalCount: history.totalCount,
          throughSeq: history.throughSeq,
          rev: history.rev,
          ...(history.playerOneSessionVersion !== undefined
            ? { playerOneSessionVersion: history.playerOneSessionVersion }
            : {}),
        },
      },
      undefined,
    );
  },
};
