/**
 * The agent scope of a chat listing: which rows an agent's view holds.
 *
 * One owner for both list queries (`session_index.list` and its count and
 * search, and the sidebar's `sidebar.chats.list`), so the two cannot disagree
 * about what an agent's chats are.
 *
 * A chat is the agent's when its key names the agent. A coding-harness chat
 * (`agent:claude:acp:*`, `agent:codex:acp:*`) is run by `claude` or `codex`,
 * which are not agents the sidebar can select, so it is also the agent's whose
 * chat started it (its `rootKey`), in two views:
 *
 * - The Helpers view takes every helper the agent's chats started, whatever
 *   agent runs it.
 * - The default Lead view and All take the harness chats the agent's chats
 *   started (a row with a `harnessMode`). The kind filter beside this keeps the
 *   ones the operator can type into in Lead and the one-shot ones in Helpers.
 *
 * Every other view stays on the agent's own chats (operator, 2026-11-13: the
 * harness chats "are not showing up in a session history").
 */

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

export function agentScopeCondition(params: {
  agentId: string;
  /** The kinds the view asks for; empty means every kind. */
  kinds?: readonly string[];
  /** The table alias the columns are read through, with its dot (`chat.`). */
  column?: string;
}): { sql: string; bindings: string[] } {
  const c = params.column ?? "";
  const kinds = params.kinds ?? [];
  const rooted = `${c}rootKey LIKE ? ESCAPE '\\'`;
  const rootPattern = `${escapeLike(`agent:${params.agentId}:`)}%`;
  if (kinds.includes("helper")) {
    return { sql: `(${c}agentId = ? OR ${rooted})`, bindings: [params.agentId, rootPattern] };
  }
  if (kinds.length === 0 || kinds.includes("chat")) {
    return {
      sql: `(${c}agentId = ? OR (${c}harnessMode IS NOT NULL AND ${c}depth > 0 AND ${rooted}))`,
      bindings: [params.agentId, rootPattern],
    };
  }
  return { sql: `${c}agentId = ?`, bindings: [params.agentId] };
}
