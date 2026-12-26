import { namedTodoResult, TodoListNotFoundError, todoResult, todoService } from "../../sessions/todos.js";
import type { GatewayRequestHandlers } from "./types.js";

function shownTodoList(sessionKey: string, name: unknown) {
  if (typeof name !== "string") {
    return undefined;
  }
  try {
    const list = todoService.viewList(sessionKey, name);
    return list.hidden ? undefined : list;
  } catch (error) {
    if (error instanceof TodoListNotFoundError) {
      return undefined;
    }
    throw error;
  }
}

/**
 * `todo.get` -- the read-only conversation TODO card in the web chat.
 *
 * The edit half is the `todo` agent tool; nothing writes through the runtime,
 * which is why this map has one verb.
 *
 * Moved from the plugin in plugin-migration chunk 14 (`src/rpc/todo.ts`); the
 * body is the plugin's and the method keeps its WRITE scope
 * (`method-scopes.ts`).
 *
 * `list` names one of the conversation's named lists. A hidden one answers as
 * one that is not there, and the unnamed list comes back without the index of
 * the others, so the web is never handed a hidden list's name to draw.
 */
export const todoHandlers: GatewayRequestHandlers = {
  "todo.get": ({ params, respond }) => {
    const sessionKey = typeof params?.sessionKey === "string" ? params.sessionKey : "";
    if (!sessionKey) {
      respond(false, { error: "missing_session_key", message: "sessionKey is required." });
      return;
    }
    if (params?.list === undefined) {
      respond(true, todoResult("view", todoService.view(sessionKey)));
      return;
    }
    const shown = shownTodoList(sessionKey, params.list);
    if (!shown) {
      respond(false, { error: "todo_list_not_found", message: "This conversation has no such list." });
      return;
    }
    respond(true, namedTodoResult("view", shown));
  },
};
