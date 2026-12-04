import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { buildTeamChatGuidanceSystemEntry, buildTeamChatTranscriptMessage } from "../../sessions/team-chat.js";
import { teamChatReplyTool } from "./reply-tool.js";
import { acknowledgeTeamChatPost, listPendingTeamChatPosts } from "./thread-store.js";

function collectPersistedPostIds(sessionManager: SessionManager): Set<string> {
  const ids = new Set<string>();
  for (const entry of sessionManager.getEntries()) {
    if (entry.type === "message") {
      const idempotencyKey = (entry.message as unknown as { idempotencyKey?: unknown }).idempotencyKey;
      if (typeof idempotencyKey === "string") {
        ids.add(idempotencyKey);
      }
    }
  }
  return ids;
}

/**
 * Move durable next-turn posts into the current transcript leaf before the
 * model context is built. The caller already owns the session write lock.
 */
export function drainPendingTeamChatPostsIntoSessionManager(
  sessionManager: SessionManager,
  sessionKey: string | undefined,
): number {
  if (!sessionKey) {
    return 0;
  }
  const pending = listPendingTeamChatPosts(sessionKey);
  if (pending.length === 0) {
    return 0;
  }
  const persisted = collectPersistedPostIds(sessionManager);
  let delivered = 0;
  for (const post of pending) {
    const idempotencyKey = `team-chat-post:${post.postId}`;
    const contextIdempotencyKey = `${idempotencyKey}:context`;
    try {
      if (!persisted.has(idempotencyKey)) {
        const message = {
          ...(buildTeamChatTranscriptMessage(post.descriptor) as unknown as Record<string, unknown>),
          idempotencyKey,
        } as unknown as AgentMessage;
        sessionManager.appendMessage(message as never);
        persisted.add(idempotencyKey);
      }
      if (!persisted.has(contextIdempotencyKey)) {
        const guidance = buildTeamChatGuidanceSystemEntry({
          teamChat: post.descriptor.teamChat,
          replyTool: teamChatReplyTool(post.descriptor.teamChat),
          idempotencyKey: contextIdempotencyKey,
        });
        if (guidance) {
          sessionManager.appendMessage(guidance as never);
          persisted.add(contextIdempotencyKey);
        }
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
