import { todoResult, todoService } from "../../sessions/todos.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * `todo.get` -- the read-only conversation TODO card in the web chat.
 *
 * The edit half is the `todo` agent tool; nothing writes through the gateway,
 * which is why this map has one verb.
 *
 * Moved from the plugin in plugin-migration chunk 14 (`src/rpc/todo.ts`); the
 * body is the plugin's and the method keeps its WRITE scope
 * (`method-scopes.ts`).
 */
export const todoHandlers: GatewayRequestHandlers = {
  "todo.get": ({ params, respond }) => {
    const sessionKey = typeof params?.sessionKey === "string" ? params.sessionKey : "";
    if (!sessionKey) {
      respond(false, { error: "missing_session_key", message: "sessionKey is required." });
      return;
    }
    respond(true, todoResult("view", todoService.view(sessionKey)));
  },
};
