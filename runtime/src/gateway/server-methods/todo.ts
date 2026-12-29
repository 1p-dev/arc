import { appCascadeFilter } from "../../apps/permissions/index.js";
import {
  namedTodoResult,
  type SessionTodoSummary,
  TodoListNotFoundError,
  todoResult,
  todoService,
} from "../../sessions/todos.js";
import { appProjectLookup } from "../app-project-lookup.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayClient, GatewayRequestHandlers } from "./types.js";

export const MAX_TODO_SUMMARY_KEYS = 100;
export type TodoSummaryResponse = { summaries: Record<string, SessionTodoSummary> };

type TodoHandlerDeps = {
  service?: Pick<typeof todoService, "summaryMany">;
  mayReachForClient?: (client: GatewayClient | null) => ((sessionKey: string) => boolean) | undefined;
};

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

function createTodoSummaryHandler(deps: TodoHandlerDeps = {}): GatewayRequestHandlers["todo.summary"] {
  const service = deps.service ?? todoService;
  const mayReachForClient =
    deps.mayReachForClient ?? ((client: GatewayClient | null) => appCascadeFilter(client, appProjectLookup));
  return ({ params, respond, client }) => {
    const rawKeys = params?.sessionKeys;
    if (!Array.isArray(rawKeys) || rawKeys.some((entry) => typeof entry !== "string")) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "sessionKeys must be an array of session key strings."),
      );
      return;
    }
    if (rawKeys.length > MAX_TODO_SUMMARY_KEYS) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `sessionKeys exceeds the limit of ${MAX_TODO_SUMMARY_KEYS} keys per call.`,
        ),
      );
      return;
    }
    const uniqueKeys = [...new Set(rawKeys.map((k) => k.trim()).filter(Boolean))];
    const mayReach = mayReachForClient(client);
    const allowedKeys = mayReach ? uniqueKeys.filter((key) => mayReach(key)) : uniqueKeys;
    if (allowedKeys.length === 0) {
      respond(true, { summaries: {} } satisfies TodoSummaryResponse);
      return;
    }
    try {
      respond(true, { summaries: service.summaryMany(allowedKeys) } satisfies TodoSummaryResponse);
    } catch (error) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, error instanceof Error ? error.message : String(error)),
      );
    }
  };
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
  "todo.summary": createTodoSummaryHandler(),
};

export function createTodoHandlers(deps: TodoHandlerDeps = {}): GatewayRequestHandlers {
  return { "todo.get": todoHandlers["todo.get"], "todo.summary": createTodoSummaryHandler(deps) };
}
