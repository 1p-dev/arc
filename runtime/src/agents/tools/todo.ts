import {
  MAX_TODO_DETAIL,
  MAX_TODO_LIST_NAME,
  MAX_TODO_TEXT,
  namedTodoResult,
  summariseTodoLists,
  TodoListLimitError,
  TodoListNotFoundError,
  TodoRevisionConflictError,
  TodoUnknownItemError,
  TodoSessionNotFoundError,
  TodoValidationError,
  todoResult,
  todoService,
  type ConversationTodoEditItem,
  type ConversationTodoState,
  type NamedTodoList,
} from "../../sessions/todos.js";

/** The list a call names, or undefined for the unnamed one. */
function namedList(params: Record<string, unknown>): string | undefined {
  if (params.list === undefined || params.list === null) {
    return undefined;
  }
  if (typeof params.list !== "string" || !params.list.trim()) {
    throw new TodoValidationError("list must be a name. Leave it out to use the unnamed list.");
  }
  return params.list;
}

/** The list a refused edit was compared with, in the shape a view of it has, so a hidden one stays a level down. */
function currentResult(current: ConversationTodoState | NamedTodoList) {
  return "name" in current ? namedTodoResult("view", current) : todoResult("view", current);
}

function todoErrorResult(error: unknown) {
  if (error instanceof TodoUnknownItemError) {
    // The current list comes back with it, as the revision conflict does:
    // the caller's next move is to rebuild the edit from what is really
    // there, and making it ask again for that is a wasted turn (#611).
    return {
      status: "error",
      error: "unknown_todo_ids",
      message: error.message,
      unknownIds: error.unknownIds,
      current: currentResult(error.current),
    };
  }
  if (error instanceof TodoRevisionConflictError) {
    return {
      status: "error",
      error: "revision_conflict",
      message: error.message,
      current: currentResult(error.current),
    };
  }
  if (error instanceof TodoListNotFoundError) {
    return { status: "error", error: "todo_list_not_found", message: error.message, lists: error.lists };
  }
  if (error instanceof TodoListLimitError) {
    return { status: "error", error: "too_many_todo_lists", message: error.message, lists: error.lists };
  }
  if (error instanceof TodoValidationError) {
    return { status: "error", error: "invalid_todos", message: error.message };
  }
  if (error instanceof TodoSessionNotFoundError) {
    return { status: "error", error: "session_not_found", message: error.message };
  }
  return {
    status: "error",
    error: "todo_failed",
    message: error instanceof Error ? error.message : String(error),
  };
}

export function createTodoTool(
  registrationCtx?: { sessionKey?: string; agentId?: string },
  service: Pick<typeof todoService, "viewAll" | "viewList" | "edit" | "editList"> = todoService,
) {
  return {
    name: "todo",
    label: "Conversation TODOs",
    description:
      "View or replace the TODO list for the CURRENT conversation. Use it for multi-step work and when the user adds work mid-turn. The list lives in session metadata, so it survives compaction. action=view returns the latest list. action=edit atomically replaces it; pass expectedRevision from the last result to avoid overwriting another agent update. Statuses: pending, in_progress, completed, failed. A failed item requires a reason. Each item's text is the short line the user reads in the list; put instructions, IDs, paths and next steps in its detail, which the web card shows folded. list names a further list beside the unnamed one, with its own items and revision; hidden: true when it is first made keeps it from being drawn for the person. Hidden is not an access rule: put no secrets in any list.",
    parameters: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["view", "edit"] },
        list: {
          type: "string",
          maxLength: MAX_TODO_LIST_NAME,
          description:
            "The name of the list to view or edit; an edit with a new name makes that list. Omit for the unnamed list, whose view also names the others.",
        },
        hidden: {
          type: "boolean",
          description:
            "For edit with list. true on a new list keeps it from being drawn; later edits need not repeat it. false shows a hidden list. A shown list can't be hidden.",
        },
        expectedRevision: {
          type: "number",
          description:
            "For edit, the revision returned by the last view/edit. Omit only for an intentional last-write-wins edit.",
        },
        items: {
          type: "array",
          maxItems: 100,
          description: "The complete replacement list for action=edit. Use [] to clear it.",
          items: {
            type: "object",
            required: ["text", "status"],
            properties: {
              id: {
                type: "string",
                description: "Keep the existing id when updating an item. Omit for a new item.",
              },
              text: {
                type: "string",
                maxLength: MAX_TODO_TEXT,
                description: "A short line naming the task, as the user reads it in the list.",
              },
              detail: {
                type: "string",
                maxLength: MAX_TODO_DETAIL,
                description:
                  "Optional instructions behind the line: IDs, paths, hashes, conditions and next steps. Shown folded under the line in the web card.",
              },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "completed", "failed"],
              },
              reason: {
                type: "string",
                maxLength: 1000,
                description: "Required when status=failed; omit for other statuses.",
              },
            },
          },
        },
      },
    } as const,
    async execute(_id: string, params: Record<string, unknown>, ctx?: any) {
      const sessionKey = (typeof ctx?.sessionKey === "string" && ctx.sessionKey) || registrationCtx?.sessionKey || "";
      const agentId = (typeof ctx?.agentId === "string" && ctx.agentId) || registrationCtx?.agentId;
      if (!sessionKey) {
        return {
          status: "error",
          error: "no_session_key",
          message: "No current conversation is available.",
        };
      }

      try {
        const list = namedList(params);
        if (params.action === "view") {
          if (list !== undefined) {
            return namedTodoResult("view", service.viewList(sessionKey, list, agentId));
          }
          const { todos, lists } = service.viewAll(sessionKey, agentId);
          return todoResult("view", todos, summariseTodoLists(lists));
        }
        if (params.action !== "edit") {
          return {
            status: "error",
            error: "invalid_action",
            message: "action must be view or edit.",
          };
        }
        if (!Array.isArray(params.items)) {
          return {
            status: "error",
            error: "missing_items",
            message: "action=edit requires the complete items array.",
          };
        }
        const expectedRevision = typeof params.expectedRevision === "number" ? params.expectedRevision : undefined;
        const items = params.items as ConversationTodoEditItem[];
        if (list !== undefined) {
          const hidden = typeof params.hidden === "boolean" ? params.hidden : undefined;
          const options = { agentId, expectedRevision, hidden };
          return namedTodoResult("edit", await service.editList(sessionKey, list, items, options));
        }
        if (params.hidden === true) {
          throw new TodoValidationError("The unnamed list can't be hidden. Name the list to hide with list.");
        }
        return todoResult("edit", await service.edit(sessionKey, items, { agentId, expectedRevision }));
      } catch (error) {
        return todoErrorResult(error);
      }
    },
  };
}
