import { getSubagentDepth, isA2aSessionKeyShape, isAcpSessionKey, isSubagentSessionKey } from "./session-key-utils.js";
import { type ChatKind, chatKindSqlCase, deriveChatKind } from "./session-kind.js";

/**
 * Unread eligibility for a chat session (T-1214).
 *
 * One rule shared by the transcript indexer (`session-index-message.ts`), the
 * direct append path (`chat-append.ts`), `sessionIndexOnMessage`, the catalogue
 * count (`sessionIndexCount`), and the one-off reset migration
 * (`2026-12-14-clear-non-operator-unread.ts`).
 *
 * Only top-level operator `chat` sessions may become unread or count toward the
 * unread badge. Worker and automation sessions never become unread:
 * - child lineage (`depth > 0` or a non-empty `leadKey`);
 * - ACP harness (`:acp:`, `acp:`), subagent (`:subagent:`, `subagent:`), and
 *   A2A (`:a2a:`, `a2a:`) keys, even when detached or persistent;
 * - non-chat kinds (`helper`, `scheduled`, `flow`, `api`), from either the
 *   stored `chatKind` column or the raw key shape.
 */
export type UnreadEligibilityInput = {
  sessionKey: string | undefined | null;
  depth?: number | null;
  leadKey?: string | null;
  chatKind?: ChatKind | string | null;
};

/** Whether a session may become unread or count toward unread chat badges. */
export function isUnreadEligibleSession(input: UnreadEligibilityInput): boolean {
  const raw = (input.sessionKey ?? "").trim();
  const lowered = raw.toLowerCase();
  if (!lowered) {
    return false;
  }
  if ((input.depth ?? 0) > 0) {
    return false;
  }
  if (typeof input.leadKey === "string" && input.leadKey.trim().length > 0) {
    return false;
  }
  if (
    isAcpSessionKey(raw) ||
    lowered.includes(":acp:") ||
    isSubagentSessionKey(raw) ||
    getSubagentDepth(raw) > 0 ||
    isA2aSessionKeyShape(raw) ||
    lowered.startsWith("a2a:") ||
    lowered.includes(":a2a:") ||
    lowered.startsWith("cron:") ||
    lowered.startsWith("flowdown:")
  ) {
    return false;
  }
  if (deriveChatKind(raw, input.depth ?? 0) !== "chat") {
    return false;
  }
  if (input.chatKind !== undefined && input.chatKind !== null && input.chatKind !== "") {
    return input.chatKind === "chat";
  }
  return true;
}

/**
 * SQL predicate matching `isUnreadEligibleSession` for a `session_index` table
 * or alias. Kept alongside the TS predicate and pinned by a parity test so the
 * indexer, count query, and reset migration cannot drift apart.
 */
export function unreadEligibleSessionSql(alias = "session_index"): string {
  const prefix = alias ? `${alias}.` : "";
  const keyExpr = `${prefix}sessionKey`;
  const lowered = `lower(trim(${keyExpr}))`;
  const derivedKind = chatKindSqlCase(keyExpr, `${prefix}depth`, "NULL");
  return [
    `length(${lowered}) > 0`,
    `COALESCE(${prefix}depth, 0) = 0`,
    `(${prefix}leadKey IS NULL OR length(trim(${prefix}leadKey)) = 0)`,
    `(${prefix}chatKind IS NULL OR ${prefix}chatKind = '' OR ${prefix}chatKind = 'chat')`,
    `(${derivedKind}) = 'chat'`,
    `${lowered} NOT LIKE 'acp:%'`,
    `instr(${lowered}, ':acp:') = 0`,
    `${lowered} NOT LIKE 'subagent:%'`,
    `instr(${lowered}, ':subagent:') = 0`,
    `${lowered} NOT LIKE 'a2a:%'`,
    `instr(${lowered}, ':a2a:') = 0`,
  ].join(" AND ");
}
