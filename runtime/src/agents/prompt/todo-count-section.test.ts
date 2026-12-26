import { describe, expect, it } from "vitest";
import { type ConversationTodoItem, createTodoService, type TodoSessionStore } from "../../sessions/todos.js";
import { readOpenTodosLine, renderOpenTodosLine } from "./todo-count-section.js";

function item(id: string, status: ConversationTodoItem["status"]): ConversationTodoItem {
  return { id, text: `Step ${id}`, status, ...(status === "failed" ? { reason: "It broke." } : {}) };
}

/** A one-row session store, the shape `todo` writes and `todo.get` reads. */
function storeWith(todos: unknown, todoLists?: unknown): TodoSessionStore {
  const row = { sessionId: "s-1", updatedAt: 1, todos, todoLists };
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
    expect(renderOpenTodosLine([item("a", "pending")])).toBe("Todo: 1 open. The `todo` tool's view action lists them.");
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
    expect(readOpenTodosLine("agent:main:main", "main", (key, id) => service.viewAll(key, id))).toBe(
      "Todo: 1 open (1 in progress). The `todo` tool's view action lists them.",
    );
    expect(readOpenTodosLine("agent:main:other", "main", (key, id) => service.viewAll(key, id))).toBe("");
  });

  it("leaves the line out when the store cannot be read, and does not throw", () => {
    const view = () => {
      throw new Error("store unreadable");
    };
    expect(readOpenTodosLine("agent:main:main", undefined, view)).toBe("");
  });

  it("names each named list with open items, a hidden one too, and still no item", () => {
    const summary = (list: string, hidden: boolean, open: number) => ({ list, hidden, open, revision: 1 });
    const lists = [summary("Market stall", false, 3), summary("Stall checks", true, 2), summary("Finished", true, 0)];
    expect(renderOpenTodosLine([], lists)).toBe('Todo: 5 open: 3 in "Market stall", 2 in "Stall checks" (hidden).');
    expect(renderOpenTodosLine([item("a", "in_progress"), item("b", "completed")], lists)).toBe(
      'Todo: 6 open: 1 in the unnamed list, 3 in "Market stall", 2 in "Stall checks" (hidden).',
    );
  });

  it("is today's text while no named list has open items", () => {
    const lists = [{ list: "Finished", hidden: false, open: 0, revision: 3 }];
    expect(renderOpenTodosLine([item("a", "pending")], lists)).toBe(renderOpenTodosLine([item("a", "pending")]));
    expect(renderOpenTodosLine([], lists)).toBe("");
  });

  it("reads the named lists from the session's row", () => {
    const own = { name: "Own", hidden: true, revision: 1, updatedAt: 1, items: [item("a", "pending")] };
    const service = createTodoService({ store: storeWith(undefined, [own]), resolveStorePath: () => "store" });
    expect(readOpenTodosLine("agent:main:main", "main", (key, id) => service.viewAll(key, id))).toBe(
      'Todo: 1 open: 1 in "Own" (hidden).',
    );
  });
});
