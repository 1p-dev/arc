import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  buildTeamChatInboundSystemContext,
  buildTeamChatTranscriptMessage,
} from "../../sessions/team-chat.js";
import { INBOUND_CONTEXT_CUSTOM_TYPE } from "../../sessions/transcript-records.js";
import { acknowledgeTeamChatPost, listPendingTeamChatPosts } from "./thread-store.js";

function collectPersistedPostIds(sessionManager: SessionManager): {
  messages: Set<string>;
  contexts: Set<string>;
} {
  const messages = new Set<string>();
  const contexts = new Set<string>();
  for (const entry of sessionManager.getEntries()) {
    if (entry.type === "message") {
      const idempotencyKey = (entry.message as unknown as { idempotencyKey?: unknown })
        .idempotencyKey;
      if (typeof idempotencyKey === "string") {
        messages.add(idempotencyKey);
      }
    } else if (
      entry.type === "custom_message" &&
      entry.customType === INBOUND_CONTEXT_CUSTOM_TYPE
    ) {
      const idempotencyKey = (entry.details as { idempotencyKey?: unknown } | undefined)
        ?.idempotencyKey;
      if (typeof idempotencyKey === "string") {
        contexts.add(idempotencyKey);
      }
    }
  }
  return { messages, contexts };
}

/**
 * Move durable next-turn posts into the current transcript leaf before the
 * model context is built. The caller already owns the session write lock.
 */
export function drainPendingTeamChatPostsIntoSessionManager(
  sessionManager: SessionManager,
  sessionKey: string | undefined,
): number {
  if (!sessionKey) return 0;
  const persisted = collectPersistedPostIds(sessionManager);
  let delivered = 0;
  for (const post of listPendingTeamChatPosts(sessionKey)) {
    const idempotencyKey = `team-chat-post:${post.postId}`;
    const contextIdempotencyKey = `${idempotencyKey}:context`;
    try {
      if (!persisted.messages.has(idempotencyKey)) {
        const inboundContext = buildTeamChatInboundSystemContext(post.descriptor.teamChat);
        if (inboundContext && !persisted.contexts.has(contextIdempotencyKey)) {
          sessionManager.appendCustomMessageEntry(
            INBOUND_CONTEXT_CUSTOM_TYPE,
            inboundContext,
            false,
            { source: "request_context", idempotencyKey: contextIdempotencyKey },
          );
          persisted.contexts.add(contextIdempotencyKey);
        }
        const message = {
          ...(buildTeamChatTranscriptMessage(post.descriptor) as unknown as Record<
            string,
            unknown
          >),
          idempotencyKey,
        } as unknown as AgentMessage;
        sessionManager.appendMessage(message as never);
        persisted.messages.add(idempotencyKey);
      }
      if (acknowledgeTeamChatPost(post.postId)) {
        delivered += 1;
      }
    } catch {
      // Keep this and later posts queued. Their order is part of the thread.
      break;
    }
  }
  return delivered;
}
