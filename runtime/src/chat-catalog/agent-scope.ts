import { HARNESS_IDS } from "../canon/harnesses/types.js";

/**
 * The agent scope of a chat listing: which rows an agent's view holds.
 *
 * One owner for both list queries (`session_index.list` and its count and
 * search, and the sidebar's `sidebar.chats.list`), so the two cannot disagree
 * about what an agent's chats are.
 *
 * A chat is the agent's when its key names the agent. A coding-harness chat
 * keyed by the harness's own name (`agent:claude:acp:*`, `agent:codex:acp:*`,
 * the seeded harness agents, and the chats from before harness agents) is also
 * the agent's whose chat started it (its `rootKey`), in two views (operator,
 * 2026-11-13):
 *
 * - The Helpers view takes every helper the agent's chats started, whatever
 *   agent runs it.
 * - The default Lead view and All take the harness chats the agent's chats
 *   started (a row with a `harnessMode`). The kind filter beside this keeps the
 *   ones the operator can type into in Lead and the one-shot ones in Helpers.
 *
 * A chat of any other harness agent (`agent:arc-coder:acp:*`) is that agent's
 * alone in Lead and All, whichever chat started it and whoever manages it now
 * (operator, 2026-11-24: they were listed under the main agent). In Helpers it
 * stays with the team that started it.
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
    const harnessIds = HARNESS_IDS.map(() => "?").join(", ");
    return {
      sql: `(${c}agentId = ? OR (${c}harnessMode IS NOT NULL AND ${c}depth > 0 AND ${c}agentId IN (${harnessIds}) AND ${rooted}))`,
      bindings: [params.agentId, ...HARNESS_IDS, rootPattern],
    };
  }
  return { sql: `${c}agentId = ?`, bindings: [params.agentId] };
}
