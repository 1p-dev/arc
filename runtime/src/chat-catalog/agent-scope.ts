/**
 * The agent scope of a chat listing: which rows an agent's view holds.
 *
 * One owner for both list queries (`session_index.list` and its count and
 * search, and the sidebar's `sidebar.chats.list`), so the two cannot disagree
 * about what an agent's chats are.
 *
 * A chat is the agent's when its key names the agent. That holds for a
 * coding-harness chat too: `agent:arc-coder:acp:*` is the chat of the harness
 * agent `arc-coder`, and `agent:claude:acp:*` and `agent:codex:acp:*` are the
 * chats of the seeded harness agents `claude` and `codex`, each a real agent the
 * sidebar can pick. Whichever chat started it and whoever manages it now, such a
 * chat lists under its own agent and under no other (operator, 2026-11-24: Claude
 * Code chats were listed under the main agent). It replaces the rule of
 * 2026-11-13 (D-d1e4a96b9ac9), which listed a harness chat under the agent whose
 * chat started it, made before harness agents.
 *
 * The one widening is the Helpers view: it takes every helper the agent's chats
 * started (its `rootKey`), whatever agent runs it, since that view is the team a
 * chat started. The kind filter beside this keeps the one-shot harness tasks in
 * it and the harness chats the operator can type into out of it.
 *
 * Every other view stays on the agent's own chats.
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
  if (params.kinds?.includes("helper")) {
    const rootPattern = `${escapeLike(`agent:${params.agentId}:`)}%`;
    return {
      sql: `(${c}agentId = ? OR ${c}rootKey LIKE ? ESCAPE '\\')`,
      bindings: [params.agentId, rootPattern],
    };
  }
  return { sql: `${c}agentId = ?`, bindings: [params.agentId] };
}
