import { describe, expect, it } from "vitest";
import { type ConversationTodoItem, createTodoService, type TodoSessionStore } from "../../sessions/todos.js";
import { readOpenTodosLine, renderOpenTodosLine } from "./todo-count-section.js";

function item(id: string, status: ConversationTodoItem["status"]): ConversationTodoItem {
  return { id, text: `Step ${id}`, status, ...(status === "failed" ? { reason: "It broke." } : {}) };
}

/** A one-row session store, the shape `todo` writes and `todo.get` reads. */
function storeWith(todos: unknown): TodoSessionStore {
  const row = { sessionId: "s-1", updatedAt: 1, todos };
  return {
    get: (_path, sessionKey) => (sessionKey === "agent:main:main" ? row : undefined),
    update: async () => null,
  };
}

describe("the open todo count", () => {
  it("counts the open items and the ones in progress, never the list", () => {
    const line = renderOpenTodosLine([
      item("a", "completed"),
      item("b", "in_progress"),
      item("c", "pending"),
      item("d", "pending"),
      item("e", "failed"),
    ]);
    expect(line).toBe("Todo: 3 open (1 in progress). The `todo` tool's view action lists them.");
    expect(line).not.toContain("Step");
  });

  it("leaves out the in-progress note when nothing is in progress", () => {
    expect(renderOpenTodosLine([item("a", "pending")])).toBe(
      "Todo: 1 open. The `todo` tool's view action lists them.",
    );
  });

  it("is nothing at all once every item is completed or failed, or the list is empty", () => {
    expect(renderOpenTodosLine([item("a", "completed"), item("b", "failed")])).toBe("");
    expect(renderOpenTodosLine([])).toBe("");
  });

  it("reads the session's live list from the store", () => {
    const service = createTodoService({
      store: storeWith({ revision: 4, updatedAt: 2, items: [item("a", "in_progress"), item("b", "completed")] }),
      resolveStorePath: () => "/state/agents/main/sessions/sessions.json",
    });
    expect(readOpenTodosLine("agent:main:main", "main", (key, id) => service.view(key, id))).toBe(
      "Todo: 1 open (1 in progress). The `todo` tool's view action lists them.",
    );
    expect(readOpenTodosLine("agent:main:other", "main", (key, id) => service.view(key, id))).toBe("");
  });

  it("leaves the line out when the store cannot be read, and does not throw", () => {
    const view = () => {
      throw new Error("store unreadable");
    };
    expect(readOpenTodosLine("agent:main:main", undefined, view)).toBe("");
  });
});
