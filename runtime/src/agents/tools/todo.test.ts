import { describe, expect, it } from "vitest";
import { createTodoService, type TodoSessionStore } from "../../sessions/todos.js";
import { createTodoTool } from "./todo.js";

const KEY = "agent:main:web:todo-tool";

function toolOn(seed: Record<string, unknown> = {}) {
  let row: Record<string, unknown> = { sessionId: "s-1", updatedAt: 1, ...seed };
  const store: TodoSessionStore = {
    get: () => row as never,
    update: async (_path, _key, update) => {
      row = { ...row, ...(await update(row as never)) };
      return row as never;
    },
  };
  let id = 0;
  const service = createTodoService({
    store,
    resolveStorePath: () => "store",
    now: () => 5,
    createId: () => `t${++id}`,
  });
  const tool = createTodoTool({ sessionKey: KEY, agentId: "main" }, service);
  return (params: Record<string, unknown>) =>
    tool.execute("call", params) as unknown as Promise<Record<string, unknown>>;
}

const items = [{ text: "Compare prices", status: "pending" }];

/**
 * What an installed phone app takes for a list to draw: `items` on the result,
 * or directly inside its `details` or `result`.
 */
function phoneDraws(result: Record<string, unknown>): boolean {
  const inside = [result.details, result.result].some(
    (value) => !!value && typeof value === "object" && "items" in value,
  );
  return "items" in result || inside;
}

describe("the todo tool's unnamed list is as it was", () => {
  it("returns the same result, with nothing added, in a chat with no named list", async () => {
    const todo = toolOn();
    const list = {
      status: "ok",
      revision: 1,
      updatedAt: 5,
      items: [{ id: "t1", text: "Compare prices", status: "pending" }],
      markdown: "[-] Compare prices",
    };
    expect(await todo({ action: "edit", items })).toEqual({ ...list, action: "edit" });
    expect(await todo({ action: "view" })).toEqual({ ...list, action: "view" });
  });

  it("lists the named ones on a view once there are any, never on an edit", async () => {
    const todo = toolOn();
    await todo({ action: "edit", list: "Market stall", items });
    await todo({ action: "edit", list: "Stall checks", hidden: true, items });
    expect((await todo({ action: "view" })).lists).toEqual([
      { list: "Market stall", hidden: false, open: 1, revision: 1 },
      { list: "Stall checks", hidden: true, open: 1, revision: 1 },
    ]);
    expect(await todo({ action: "edit", items })).not.toHaveProperty("lists");
  });

  it("can't be hidden, and says to name the list", async () => {
    const refused = await toolOn()({ action: "edit", hidden: true, items });
    expect(refused).toMatchObject({ status: "error", error: "invalid_todos" });
    expect(refused.message).toMatch(/Name the list to hide with list/);
  });
});

describe("the todo tool's named lists", () => {
  it("gives a shown list today's fields, its name, and its name in bold on the text", async () => {
    expect(await toolOn()({ action: "edit", list: "Market stall", items })).toEqual({
      status: "ok",
      action: "edit",
      list: "Market stall",
      revision: 1,
      updatedAt: 5,
      items: [{ id: "t1", text: "Compare prices", status: "pending" }],
      markdown: "**Market stall**\n[-] Compare prices",
    });
  });

  it("keeps a hidden list a level down, with no items to draw and no text to send", async () => {
    const todo = toolOn();
    const made = await todo({ action: "edit", list: "Stall checks", hidden: true, items });
    const seen = await todo({ action: "view", list: "Stall checks" });
    const conflict = await todo({ action: "edit", list: "Stall checks", expectedRevision: 9, items });
    const unknown = await todo({
      action: "edit",
      list: "Stall checks",
      expectedRevision: 1,
      items: [{ id: "none", text: "Compare prices", status: "pending" }],
    });

    expect(made).toMatchObject({ hiddenList: { list: "Stall checks", revision: 1, items: [{ id: "t1" }] } });
    expect(conflict).toMatchObject({ error: "revision_conflict", current: { hiddenList: { revision: 1 } } });
    expect(unknown).toMatchObject({ error: "unknown_todo_ids", current: { hiddenList: { revision: 1 } } });
    for (const result of [made, seen, conflict, unknown]) {
      expect(phoneDraws(result)).toBe(false);
      expect(JSON.stringify(result)).not.toContain("markdown");
    }
    // The same reader does draw a shown list, so the check above can fail.
    expect(phoneDraws(await todo({ action: "edit", list: "Market stall", items }))).toBe(true);
  });

  it("names its option list, since the phone apps print an argument called name", () => {
    const properties = createTodoTool().parameters.properties;
    expect(properties).toHaveProperty("list");
    expect(properties).not.toHaveProperty("name");
  });

  it("answers a name that is not there with the names that are", async () => {
    const todo = toolOn();
    await todo({ action: "edit", list: "Market stall", items });
    expect(await todo({ action: "view", list: "Shopping" })).toMatchObject({
      status: "error",
      error: "todo_list_not_found",
      lists: [{ list: "Market stall" }],
    });
    expect(await todo({ action: "edit", list: "", items })).toMatchObject({ error: "invalid_todos" });
  });
});
