import type { DatabaseSync } from "node:sqlite";
import { isA2aHostedSessionKeyShape } from "../../a2a/conversation/hosted-turn.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { leadKeyOf, type LineageEntryReader } from "../../sessions/session-lineage.js";
import { isSessionAncestor } from "../../sessions/session-subtree.js";
import {
  formatQueueSummaryPhrase,
  hasQueuedInputFromSender,
  readSessionInputQueue,
  type SessionInputQueueItemView,
} from "../session-input/queue-view.js";
import { checkAgentChatRequesterAccess, resolveAgentChatToolContext, type AgentChatRuntimeOptions } from "./target.js";
import { resolveNamed } from "./teammate-move.js";
import { hasTeamChatThreadFrom } from "./thread-store.js";

/**
 * `teammate action=queue`: inspect a session's waiting `session_input_queue`
 * (count, oldest age, origin breakdown, and metadata-only items — never
 * message body) for its lead or a sender that has messaged it (T-7e2c9a14b5f3
 * item 5).
 *
 * Fail-closed authorization:
 * - Self or an ancestor (`isSessionAncestor`, clamped to direct children when
 *   sandboxed): sees all waiting rows' metadata (`viewerRole: "self" | "lead"`).
 * - Non-lead sender (not sandboxed, not a hosted chat, with an existing
 *   team-chat thread or a waiting row from itself in the target's queue): sees
 *   aggregate count/age/origins + ONLY its own waiting items (`viewerRole: "sender"`).
 * - Anyone else: refused (`status: "forbidden"`).
 */

export type TeammateQueueViewerRole = "self" | "lead" | "sender";

export type TeammateQueueResult =
  | {
      status: "ok";
      action: "queue";
      viewerRole: TeammateQueueViewerRole;
      sessionKey: string;
      count: number;
      waitingCount: number;
      otherCount?: number;
      oldestAgeMs?: number;
      oldestAge?: string;
      oldestSentAt?: string;
      origins: Record<string, number>;
      items: SessionInputQueueItemView[];
      truncated: boolean;
      text: string;
    }
  | { status: string; action: "queue"; error: string };

function readArg(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function renderQueueText(params: {
  sessionKey: string;
  count: number;
  waitingCount: number;
  oldestAgeMs?: number;
  oldestAge?: string;
  oldestSentAt?: string;
  origins: Record<string, number>;
  otherCount?: number;
  viewerRole: TeammateQueueViewerRole;
}): string {
  if (params.count === 0) {
    return `${params.sessionKey}: queue is empty.`;
  }
  const summary =
    params.oldestAgeMs !== undefined && params.oldestAge && params.oldestSentAt
      ? formatQueueSummaryPhrase({
          count: params.count,
          waitingCount: params.waitingCount,
          oldestAgeMs: params.oldestAgeMs,
          oldestAge: params.oldestAge,
          oldestSentAt: params.oldestSentAt,
          origins: params.origins,
        })
      : `${params.count} queued`;
  const scopeNote =
    params.viewerRole === "sender" && params.otherCount && params.otherCount > 0
      ? ` (${params.count - params.otherCount} from you, ${params.otherCount} other)`
      : "";
  return `${params.sessionKey}: ${summary}${scopeNote}.`;
}

export async function runTeammateQueue(
  input: Record<string, unknown>,
  options: AgentChatRuntimeOptions,
  deps: {
    now?: () => number;
    db?: DatabaseSync;
    readLineage?: LineageEntryReader;
  } = {},
): Promise<TeammateQueueResult> {
  const context = resolveAgentChatToolContext(options);
  const callerAccess = checkAgentChatRequesterAccess(context);
  if (!callerAccess.ok) {
    return { status: callerAccess.status, action: "queue", error: callerAccess.error };
  }
  const callerKey = context.requesterSessionKey;
  const rawSessionKey = readArg(input.sessionKey);
  const rawLabel = readArg(input.label);
  if (rawSessionKey && rawLabel) {
    return {
      status: "error",
      action: "queue",
      error: "Name the target by sessionKey or label, not both (or omit both for your own queue).",
    };
  }

  let targetKey = callerKey;
  if (rawSessionKey) {
    const loaded = context.loadSessionEntry(rawSessionKey);
    targetKey = loaded.entry ? loaded.canonicalKey : rawSessionKey;
  } else if (rawLabel) {
    const named = resolveNamed(callerKey, rawLabel);
    if (named.ok) {
      targetKey = named.key;
    } else if (options.callGateway) {
      try {
        const resolved = (await options.callGateway({
          method: "sessions.resolve",
          params: { label: rawLabel },
        })) as { key?: string } | undefined;
        if (typeof resolved?.key === "string" && resolved.key.trim()) {
          targetKey = resolved.key.trim();
        } else {
          return { status: named.status, action: "queue", error: named.error };
        }
      } catch {
        return { status: named.status, action: "queue", error: named.error };
      }
    } else {
      return { status: named.status, action: "queue", error: named.error };
    }
  }

  const db = deps.db ?? getPlayerOneDb();
  const nowMs = (deps.now ?? Date.now)();
  let viewerRole: TeammateQueueViewerRole | undefined;
  if (targetKey === callerKey) {
    viewerRole = "self";
  } else if (isA2aHostedSessionKeyShape(callerKey)) {
    return {
      status: "forbidden",
      action: "queue",
      error: "A chat another instance opened cannot inspect another local session's queue.",
    };
  } else if (isSessionAncestor({ ancestorKey: callerKey, sessionKey: targetKey, read: deps.readLineage })) {
    if (context.requesterSandboxed) {
      const targetEntry = deps.readLineage ? deps.readLineage(targetKey) : context.loadSessionEntry(targetKey).entry;
      if (leadKeyOf(targetEntry) === callerKey) {
        viewerRole = "lead";
      }
    } else {
      viewerRole = "lead";
    }
  } else if (!context.requesterSandboxed) {
    if (hasTeamChatThreadFrom(callerKey, targetKey) || hasQueuedInputFromSender(db, targetKey, callerKey)) {
      viewerRole = "sender";
    }
  }

  if (!viewerRole) {
    return {
      status: "forbidden",
      action: "queue",
      error: "You can only inspect the queue of your own session, a session below you, or a session you have messaged.",
    };
  }

  const detail = readSessionInputQueue(db, targetKey, { now: nowMs });
  if (viewerRole === "sender") {
    const ownItems = detail.items.filter((item) => item.fromSessionKey === callerKey);
    const otherCount = Math.max(0, detail.count - ownItems.length);
    return {
      status: "ok",
      action: "queue",
      viewerRole,
      sessionKey: detail.sessionKey,
      count: detail.count,
      waitingCount: detail.waitingCount,
      otherCount,
      ...(detail.oldestAgeMs !== undefined ? { oldestAgeMs: detail.oldestAgeMs } : {}),
      ...(detail.oldestAge ? { oldestAge: detail.oldestAge } : {}),
      ...(detail.oldestSentAt ? { oldestSentAt: detail.oldestSentAt } : {}),
      origins: detail.origins,
      items: ownItems,
      truncated: detail.truncated,
      text: renderQueueText({ ...detail, otherCount, viewerRole }),
    };
  }

  return {
    status: "ok",
    action: "queue",
    viewerRole,
    sessionKey: detail.sessionKey,
    count: detail.count,
    waitingCount: detail.waitingCount,
    ...(detail.oldestAgeMs !== undefined ? { oldestAgeMs: detail.oldestAgeMs } : {}),
    ...(detail.oldestAge ? { oldestAge: detail.oldestAge } : {}),
    ...(detail.oldestSentAt ? { oldestSentAt: detail.oldestSentAt } : {}),
    origins: detail.origins,
    items: detail.items,
    truncated: detail.truncated,
    text: renderQueueText({ ...detail, viewerRole }),
  };
}
