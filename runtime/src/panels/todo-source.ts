/**
 * A to-do list's tab: one of the chat's own lists, moved out of the transcript by the person. The page draws it with
 * the transcript's own list and reads it through `todo.get`, so a tab authorizes nothing; what is checked here is that
 * it names a list of this chat that the person is shown.
 */
import { TodoListNotFoundError, todoService } from "../sessions/todos.js";
import type { PanelRefusal } from "./state.js";
import type { PanelActor, PanelTodoSource } from "./types.js";

type TodoTabSource = { ok: true; source: PanelTodoSource } | PanelRefusal;

const MAX_LIST_NAME = 200;
const MAX_CALL_ID = 200;

function refuse(code: string, message: string): PanelRefusal {
  return { ok: false, code, message };
}

/** One bounded line with no control characters: a name or an id that can be written into the agent's context. */
function plainLine(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim() !== "" && value.length <= max && !/\p{Cc}/u.test(value);
}

/** The shape: `{ list?, from? }`. No `list` is the chat's unnamed list. */
export function parseTodoTabSource(raw: Record<string, unknown>): TodoTabSource {
  const { list } = raw;
  // Some providers' call ids run past the limit. Without it the list still opens, its line at the list's newest call.
  const from = typeof raw.from === "string" && raw.from.length > MAX_CALL_ID ? undefined : raw.from;
  if (list !== undefined && !plainLine(list, MAX_LIST_NAME)) {
    return refuse("invalid_source", "list must be the name of a to-do list in this chat.");
  }
  if (from !== undefined && !plainLine(from, MAX_CALL_ID)) {
    return refuse("invalid_source", "from must be the id of the call the list was drawn at.");
  }
  return {
    ok: true,
    source: { ...(list === undefined ? {} : { list: list.trim() }), ...(from === undefined ? {} : { from }) },
  };
}

function shownListName(sessionKey: string, name: string): string | null {
  try {
    const list = todoService.viewList(sessionKey, name);
    return list.hidden ? null : list.name;
  } catch (error) {
    if (error instanceof TodoListNotFoundError) {
      return null;
    }
    throw error;
  }
}

/**
 * The access half. Only the person moves a list, so a list never opens by itself. A hidden list is refused in the words
 * of one that is not there, as `todo.get` does. The name comes back as the list spells it, so one list is one tab.
 */
export function resolveTodoTab(source: PanelTodoSource, sessionKey: string, actor: PanelActor): TodoTabSource {
  if (actor !== "operator") {
    return refuse("invalid_kind", "Only the person moves a to-do list into a tab. Keep the list with the todo tool.");
  }
  if (source.list === undefined) {
    return { ok: true, source };
  }
  const name = shownListName(sessionKey, source.list);
  return name === null
    ? refuse("todo_list_not_found", "This conversation has no such list.")
    : { ok: true, source: { ...source, list: name } };
}
