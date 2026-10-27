import {
  MAX_TODO_DETAIL,
  MAX_TODO_TEXT,
  TodoRevisionConflictError,
  TodoUnknownItemError,
  TodoSessionNotFoundError,
  TodoValidationError,
  todoResult,
  todoService,
  type ConversationTodoEditItem,
} from "../../sessions/todos.js";

export function createTodoTool(
  registrationCtx?: { sessionKey?: string; agentId?: string },
  service: Pick<typeof todoService, "view" | "edit"> = todoService,
) {
  return {
    name: "todo",
    label: "Conversation TODOs",
    description:
      "View or replace the TODO list for the CURRENT conversation. Use it for multi-step work and when the user adds work mid-turn. The list lives in session metadata, so it survives compaction. action=view returns the latest list. action=edit atomically replaces it; pass expectedRevision from the last result to avoid overwriting another agent update. Statuses: pending, in_progress, completed, failed. A failed item requires a reason. Each item's text is the short line the user reads in the list; put instructions, IDs, paths and next steps in its detail, which the web card shows folded.",
    parameters: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["view", "edit"] },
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
        if (params.action === "view") {
          return todoResult("view", service.view(sessionKey, agentId));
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
        const state = await service.edit(sessionKey, params.items as ConversationTodoEditItem[], {
          agentId,
          expectedRevision,
        });
        return todoResult("edit", state);
      } catch (error) {
        if (error instanceof TodoUnknownItemError) {
          // The current list comes back with it, as the revision conflict does:
          // the caller's next move is to rebuild the edit from what is really
          // there, and making it ask again for that is a wasted turn (#611).
          return {
            status: "error",
            error: "unknown_todo_ids",
            message: error.message,
            unknownIds: error.unknownIds,
            current: todoResult("view", error.current),
          };
        }
        if (error instanceof TodoRevisionConflictError) {
          return {
            status: "error",
            error: "revision_conflict",
            message: error.message,
            current: todoResult("view", error.current),
          };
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
    },
  };
}
