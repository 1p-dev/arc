import type { DatabaseSync } from "node:sqlite";
import { isA2aHostedSessionKeyShape } from "../../a2a/conversation/hosted-turn.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { isA2aSessionKeyShape } from "../../sessions/session-key-utils.js";
import { leadKeyOf, type LineageEntryReader } from "../../sessions/session-lineage.js";
import { isSessionAncestor } from "../../sessions/session-subtree.js";
import {
  formatQueueSummaryPhrase,
  hasQueuedInputFromSender,
  readSessionInputQueue,
  type SessionInputQueueItemView,
} from "../session-input/queue-view.js";
import { resolveSubagentReach } from "../subagent-reach.js";
import { checkAgentChatRequesterAccess, resolveAgentChatToolContext, type AgentChatRuntimeOptions } from "./target.js";
import { resolveNamed } from "./teammate-move.js";
import { hasTeamChatThreadFrom } from "./thread-store.js";
import { isOperatorsOwnChat } from "./trusted-contact.js";

/**
 * `teammate action=queue`: inspect a session's waiting `session_input_queue`
 * (count, oldest age, origin breakdown, and metadata-only items — never
 * message body) for its lead or a sender that has messaged it (T-7e2c9a14b5f3
 * item 5).
 *
 * Fail-closed authorization via `resolveSubagentReach`:
 * - Self (`target === caller`): sees all waiting rows' metadata (`viewerRole: "self"`).
 * - Hosted/a2a chat asking about another session: refused (`status: "forbidden"`).
 * - `reach === "descendants"` (non-sandboxed local turn with runId, not an
 *   unowned `remote_peer` turn, not a2a-shaped):
 *   - Proven ancestor (`isSessionAncestor`): `viewerRole: "lead"`, all rows' metadata.
 *   - Prior sender (`hasTeamChatThreadFrom` or own row in queue): `viewerRole: "sender"`,
 *     aggregate count/age/origins + ONLY its own waiting items (filtered across all rows
 *     before windowing, never leaking third-party sender keys or bodies).
 * - `reach === "children"` (sandboxed, missing runId, or unowned `remote_peer` turn):
 *   - Direct child only (`isSessionAncestor` and `leadKeyOf(target) === caller`): `viewerRole: "lead"`.
 *   - No grandchild access and no `sender` role on peers.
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

/**
 * Whether a sender turn may see an aggregate `targetQueue` summary on a send
 * response: matches `teammate action=queue`'s sender rule (`reach === "descendants"`,
 * not a hosted or a2a-shaped chat).
 */
export function canSeeTargetQueueSummary(callerKey: string, options: AgentChatRuntimeOptions): boolean {
  if (isA2aHostedSessionKeyShape(callerKey) || isA2aSessionKeyShape(callerKey)) {
    return false;
  }
  return (
    resolveSubagentReach({
      sessionKey: callerKey,
      sandboxed: options.sandboxed,
      runId: options.runId,
      senderIsOwner: options.senderIsOwner,
    }) === "descendants"
  );
}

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
    params.viewerRole === "sender" && params.otherCount !== undefined && params.otherCount > 0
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
        const resolved = await options.callGateway<{ key?: string } | undefined>({
          method: "sessions.resolve",
          params: { label: rawLabel },
        });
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
  const reach = resolveSubagentReach({
    sessionKey: callerKey,
    sandboxed: options.sandboxed,
    runId: options.runId,
    senderIsOwner: options.senderIsOwner,
  });

  let viewerRole: TeammateQueueViewerRole | undefined;
  if (targetKey === callerKey) {
    viewerRole = "self";
  } else if (isA2aHostedSessionKeyShape(callerKey) || isA2aSessionKeyShape(callerKey)) {
    return {
      status: "forbidden",
      action: "queue",
      error: "A chat another instance opened cannot inspect another local session's queue.",
    };
  } else if (isSessionAncestor({ ancestorKey: callerKey, sessionKey: targetKey, read: deps.readLineage })) {
    if (reach === "descendants") {
      viewerRole = "lead";
    } else {
      const targetEntry = deps.readLineage ? deps.readLineage(targetKey) : context.loadSessionEntry(targetKey).entry;
      if (leadKeyOf(targetEntry) === callerKey) {
        viewerRole = "lead";
      }
    }
  } else if (reach === "descendants" && !(context.outsideTurn && isOperatorsOwnChat(targetKey, context))) {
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

  const detail = readSessionInputQueue(db, targetKey, {
    now: nowMs,
    ...(viewerRole === "sender" ? { fromSessionKey: callerKey } : {}),
  });

  return {
    status: "ok",
    action: "queue",
    viewerRole,
    sessionKey: detail.sessionKey,
    count: detail.count,
    waitingCount: detail.waitingCount,
    ...(detail.otherCount !== undefined ? { otherCount: detail.otherCount } : {}),
    ...(detail.oldestAgeMs !== undefined ? { oldestAgeMs: detail.oldestAgeMs } : {}),
    ...(detail.oldestAge ? { oldestAge: detail.oldestAge } : {}),
    ...(detail.oldestSentAt ? { oldestSentAt: detail.oldestSentAt } : {}),
    origins: detail.origins,
    items: detail.items,
    truncated: detail.truncated,
    text: renderQueueText({ ...detail, viewerRole }),
  };
}
