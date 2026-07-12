import { describe, expect, it } from "vitest";

import {
  TodoRevisionConflictError,
  createTodoService,
  renderConversationTodosMarkdown,
  type TodoSessionStore,
} from "../../plugin/src/todos.js";
import { createTodoTool } from "../../plugin/src/tools/todo.js";

function createFakeStore(seed: Record<string, Record<string, unknown>> = {}) {
  const rows = new Map(Object.entries(seed));
  const store: TodoSessionStore = {
    get(_storePath, sessionKey) {
      return rows.get(sessionKey) as never;
    },
    async update(_storePath, sessionKey, update) {
      const current = rows.get(sessionKey);
      if (!current) return null;
      const patch = await update(current as never);
      if (!patch) return null;
      const next = { ...current, ...patch };
      rows.set(sessionKey, next);
      return next as never;
    },
  };
  return { rows, store };
}

describe("conversation TODO service", () => {
  it("stores a normalised list on the current session row", async () => {
    const key = "agent:main:aa:test";
    const { rows, store } = createFakeStore({ [key]: { sessionId: "s1", updatedAt: 1 } });
    let id = 0;
    const service = createTodoService({
      store,
      resolveStorePath: () => "store",
      now: () => 123,
      createId: () => `todo-${++id}`,
    });

    const state = await service.edit(key, [
      { text: "  Build   the core  ", status: "in_progress" },
      { text: "Test it", status: "pending" },
      { text: "Publish it", status: "failed", reason: "  Registry   unavailable  " },
    ]);

    expect(state).toEqual({
      revision: 1,
      updatedAt: 123,
      items: [
        { id: "todo-1", text: "Build the core", status: "in_progress" },
        { id: "todo-2", text: "Test it", status: "pending" },
        {
          id: "todo-3",
          text: "Publish it",
          status: "failed",
          reason: "Registry unavailable",
        },
      ],
    });
    expect(rows.get(key)?.todos).toEqual(state);
    expect(service.view(key)).toEqual(state);
  });

  it("exposes the same view/edit contract through the agent tool", async () => {
    const key = "agent:main:aa:test";
    const { store } = createFakeStore({ [key]: { sessionId: "s1", updatedAt: 1 } });
    const service = createTodoService({
      store,
      resolveStorePath: () => "store",
      now: () => 10,
      createId: () => "todo-a",
    });
    const tool = createTodoTool({ sessionKey: key, agentId: "main" }, service);

    const edited = await tool.execute("call-1", {
      action: "edit",
      expectedRevision: 0,
      items: [{ text: "Use the tool", status: "failed", reason: "Dependency unavailable" }],
    });
    expect(edited).toMatchObject({
      status: "ok",
      action: "edit",
      revision: 1,
      markdown: "- [ ] Use the tool _(failed)_\n  - Reason: Dependency unavailable",
    });
    expect(await tool.execute("call-2", { action: "view" })).toMatchObject({
      status: "ok",
      action: "view",
      revision: 1,
    });
  });

  it("rejects a stale agent edit with the latest state", async () => {
    const key = "agent:main:aa:test";
    const current = {
      revision: 4,
      updatedAt: 100,
      items: [{ id: "a", text: "Current", status: "pending" as const }],
    };
    const { store } = createFakeStore({
      [key]: { sessionId: "s1", updatedAt: 1, todos: current },
    });
    const service = createTodoService({ store, resolveStorePath: () => "store" });

    await expect(
      service.edit(key, [{ id: "a", text: "Stale", status: "completed" }], {
        expectedRevision: 3,
      }),
    ).rejects.toMatchObject<TodoRevisionConflictError>({ current });
  });

  it("requires a reason for failed items", async () => {
    const key = "agent:main:aa:test";
    const { store } = createFakeStore({ [key]: { sessionId: "s1", updatedAt: 1 } });
    const service = createTodoService({ store, resolveStorePath: () => "store" });

    await expect(service.edit(key, [{ text: "Publish it", status: "failed" }])).rejects.toThrow(
      "needs a failure reason",
    );
  });

  it("renders a channel-safe Markdown checklist", () => {
    expect(
      renderConversationTodosMarkdown([
        { id: "a", text: "First", status: "completed" },
        { id: "b", text: "Second", status: "in_progress" },
        { id: "c", text: "Third", status: "pending" },
        { id: "d", text: "Fourth", status: "failed", reason: "Dependency unavailable" },
      ]),
    ).toBe(
      "- [x] First\n- [ ] Second _(in progress)_\n- [ ] Third\n- [ ] Fourth _(failed)_\n  - Reason: Dependency unavailable",
    );
  });
});
