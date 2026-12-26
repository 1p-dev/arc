import {
  type ConversationTodoItem,
  isOpenTodo,
  summariseTodoLists,
  type TodoListSummary,
  todoService,
} from "../../sessions/todos.js";

/**
 * How many of the chat's todo items are still open, as one line on the
 * model-bound tail (`appendTrailingModelContext`), never the list itself.
 *
 * The list lives on `SessionEntry.todos` (named ones on `todoLists`), outside the transcript, so a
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
 */
export function renderOpenTodosLine(
  items: readonly ConversationTodoItem[],
  lists: readonly TodoListSummary[] = [],
): string {
  const open = items.filter(isOpenTodo);
  const named = lists.filter((list) => list.open > 0);
  if (named.length > 0) {
    return renderOpenListsLine(open.length, named);
  }
  if (open.length === 0) {
    return "";
  }
  const active = open.filter((item) => item.status === "in_progress").length;
  const activeNote = active > 0 ? ` (${active} in progress)` : "";
  return `Todo: ${open.length} open${activeNote}. The \`todo\` tool's view action lists them.`;
}

/**
 * The line once a named list has open items: the count of each list by name,
 * hidden ones too, since the line is there so an agent does not lose its own
 * work after a compaction. Still no item.
 */
function renderOpenListsLine(unnamedOpen: number, named: readonly TodoListSummary[]): string {
  const total = named.reduce((sum, list) => sum + list.open, unnamedOpen);
  const parts = [
    ...(unnamedOpen > 0 ? [`${unnamedOpen} in the unnamed list`] : []),
    ...named.map((list) => `${list.open} in ${JSON.stringify(list.list)}${list.hidden ? " (hidden)" : ""}`),
  ];
  return `Todo: ${total} open: ${parts.join(", ")}.`;
}

/**
 * The line for a session's live lists. A store fault leaves the line out: it
 * must never fail the prompt it rides.
 */
export function readOpenTodosLine(
  sessionKey: string,
  agentId?: string,
  view: typeof todoService.viewAll = (key, id) => todoService.viewAll(key, id),
): string {
  try {
    const { todos, lists } = view(sessionKey, agentId);
    return renderOpenTodosLine(todos.items, summariseTodoLists(lists));
  } catch {
    return "";
  }
}
