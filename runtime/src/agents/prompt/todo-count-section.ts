import { type ConversationTodoItem, type ConversationTodoState, todoService } from "../../sessions/todos.js";

/**
 * How many of the chat's todo items are still open, as one line on the
 * model-bound tail (`appendTrailingModelContext`), never the list itself.
 *
 * The list lives on `SessionEntry.todos`, outside the transcript, so a
 * compaction keeps it but takes away every `todo` result the model had read.
 * This line is what tells the model afterwards that a list is still open. It
 * rides the tail beside the surfaces and the open operator questions: the
 * count moves as items close, and anything that moves in the system prompt
 * would throw away the conversation's cache (operator ruling 2026-09-11). The
 * tail is a hidden `agent-turn-context` entry, written only when its text
 * changed and written afresh after a compaction (`trailing-model-context.ts`),
 * so the line costs its own tokens once per change and never reaches the
 * visible chat.
 *
 * A count, not the list (operator, 2026-11-16: the list on every turn would
 * cost a lot in tokens): the `todo` tool's view action gives the items and
 * their detail. Nothing at all once no item is pending or in progress.
 *
 * A known gap, shared with the open operator questions and the disk
 * safeguard: a run whose tail is empty writes no copy (`run/attempt.ts`), so
 * when the last item closes on a tail with nothing else on it, the copy before
 * still says items are open until a compaction. The standard path's tail
 * always carries the component versions, so only a custom base prompt meets it.
 */
export function renderOpenTodosLine(items: readonly ConversationTodoItem[]): string {
  const open = items.filter((item) => item.status === "pending" || item.status === "in_progress");
  if (open.length === 0) {
    return "";
  }
  const active = open.filter((item) => item.status === "in_progress").length;
  const activeNote = active > 0 ? ` (${active} in progress)` : "";
  return `Todo: ${open.length} open${activeNote}. The \`todo\` tool's view action lists them.`;
}

/**
 * The line for a session's live list. A store fault leaves the line out: it
 * must never fail the prompt it rides.
 */
export function readOpenTodosLine(
  sessionKey: string,
  agentId?: string,
  view: (sessionKey: string, agentId?: string) => ConversationTodoState = (key, id) => todoService.view(key, id),
): string {
  try {
    return renderOpenTodosLine(view(sessionKey, agentId).items);
  } catch {
    return "";
  }
}
