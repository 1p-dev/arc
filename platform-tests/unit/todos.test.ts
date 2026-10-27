import { describe, expect, it } from "vitest";

import {
  MAX_TODO_DETAIL,
  MAX_TODO_TEXT,
  TodoRevisionConflictError,
  createTodoService,
  renderConversationTodosMarkdown,
  type TodoSessionStore,
} from "../../runtime/src/sessions/todos.js";
import { createTodoTool } from "../../runtime/src/agents/tools/todo.js";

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
      markdown: "[!] Use the tool\n    Reason: Dependency unavailable",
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
    ).rejects.toMatchObject({ current } satisfies Partial<TodoRevisionConflictError>);
  });

  // #611. Two edits on mai passed mistyped item ids together with
  // expectedRevision, and the tool returned ok and adopted them as new items.
  // expectedRevision is the caller saying "I know the current state"; silently
  // inventing items it named defeats the check, because an edit built against a
  // stale or corrupted view then looks exactly like a correct one.
  it("refuses an edit naming an id the current list does not have, and names it", async () => {
    const key = "agent:main:aa:test";
    const current = {
      revision: 2,
      updatedAt: 1,
      items: [{ id: "real-id", text: "Current", status: "pending" as const }],
    };
    const { store } = createFakeStore({
      [key]: { sessionId: "s1", updatedAt: 1, todos: current },
    });
    const service = createTodoService({ store, resolveStorePath: () => "store" });

    await expect(
      service.edit(
        key,
        [
          { id: "real-id", text: "Current", status: "pending" },
          { id: "typo-id-d2b2344ffcd16", text: "Mistyped", status: "pending" },
        ],
        { expectedRevision: 2 },
      ),
    ).rejects.toThrow(/typo-id-d2b2344ffcd16/);
  });

  it("still adds a genuinely new item under expectedRevision, which is the inversion", async () => {
    const key = "agent:main:aa:test";
    const current = {
      revision: 2,
      updatedAt: 1,
      items: [{ id: "real-id", text: "Current", status: "pending" as const }],
    };
    const { store } = createFakeStore({
      [key]: { sessionId: "s1", updatedAt: 1, todos: current },
    });
    const service = createTodoService({ store, resolveStorePath: () => "store" });

    // No id supplied: the caller is not claiming this one already exists.
    const next = await service.edit(
      key,
      [
        { id: "real-id", text: "Current", status: "pending" },
        { text: "Genuinely new", status: "pending" },
      ],
      { expectedRevision: 2 },
    );
    expect(next.items).toHaveLength(2);
  });

  it("leaves an edit with no expectedRevision alone, which is the other inversion", async () => {
    // Without expectedRevision the caller makes no claim about the current
    // state, so adopting an id it supplied is not a contradiction.
    const key = "agent:main:aa:test";
    const { store } = createFakeStore({ [key]: { sessionId: "s1", updatedAt: 1 } });
    const service = createTodoService({ store, resolveStorePath: () => "store" });

    const next = await service.edit(key, [{ id: "made-up", text: "Fine", status: "pending" }]);
    expect(next.items).toHaveLength(1);
  });

  it("stores an item's detail beside its short line, keeping the detail's line breaks", async () => {
    const key = "agent:main:aa:test";
    const { store } = createFakeStore({ [key]: { sessionId: "s1", updatedAt: 1 } });
    let id = 0;
    const service = createTodoService({ store, resolveStorePath: () => "store", createId: () => `todo-${++id}` });

    const state = await service.edit(key, [
      {
        text: "Send the revised agreement to Mai",
        status: "pending",
        detail: "  Await   Frank's approval.\r\n\n\n\nThen replace shared/abc/agreement.pdf.  ",
      },
      { text: "Tell Frank", status: "pending", detail: "   " },
    ]);

    expect(state.items).toEqual([
      {
        id: "todo-1",
        text: "Send the revised agreement to Mai",
        status: "pending",
        detail: "Await Frank's approval.\n\nThen replace shared/abc/agreement.pdf.",
      },
      { id: "todo-2", text: "Tell Frank", status: "pending" },
    ]);
  });

  // The operator saw a 330-character line holding hashes, paths and conditions:
  // the line is what the user reads, so a long one is refused and the refusal
  // says where the rest goes.
  it("refuses a line longer than a short note and points the agent at detail", async () => {
    const key = "agent:main:aa:test";
    const { store } = createFakeStore({ [key]: { sessionId: "s1", updatedAt: 1 } });
    const service = createTodoService({ store, resolveStorePath: () => "store" });

    await expect(service.edit(key, [{ text: "x".repeat(MAX_TODO_TEXT + 1), status: "pending" }])).rejects.toThrow(
      /at most 120 and put the instructions, IDs and next steps in detail/,
    );
    await expect(
      service.edit(key, [{ text: "Fine", status: "pending", detail: "y".repeat(MAX_TODO_DETAIL + 1) }]),
    ).rejects.toThrow(/detail exceeds/);
    await expect(
      service.edit(key, [{ text: "x".repeat(MAX_TODO_TEXT), status: "pending", detail: "y".repeat(MAX_TODO_DETAIL) }]),
    ).resolves.toMatchObject({ revision: 1 });
  });

  it("reads back a stored item whose detail is malformed as a plain line rather than dropping it", () => {
    const key = "agent:main:aa:test";
    const { store } = createFakeStore({
      [key]: {
        sessionId: "s1",
        updatedAt: 1,
        todos: {
          revision: 1,
          updatedAt: 1,
          items: [
            { id: "a", text: "Kept", status: "pending", detail: { not: "text" } },
            { id: "b", text: "Too long", status: "pending", detail: "z".repeat(MAX_TODO_DETAIL + 1) },
          ],
        },
      },
    });
    const service = createTodoService({ store, resolveStorePath: () => "store" });

    expect(service.view(key).items).toEqual([
      { id: "a", text: "Kept", status: "pending" },
      { id: "b", text: "Too long", status: "pending" },
    ]);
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
        { id: "e", text: "Fifth", status: "pending", detail: "Folded away on a text channel" },
      ]),
    ).toBe(
      "[x] First\n[>] Second\n[-] Third\n[!] Fourth\n    Reason: Dependency unavailable\n[-] Fifth",
    );
  });
});
