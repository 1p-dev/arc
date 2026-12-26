import { describe, expect, it } from "vitest";
import { MAX_TODO_LISTS, parseTodoLists, takeOpenTodoLists } from "./todo-lists.js";
import { createTodoService, type TodoSessionStore } from "./todos.js";

const KEY = "agent:main:web:lists";

/** One session row in memory, updated the way the session store updates it. */
function serviceOn(seed: Record<string, unknown> = {}) {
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
    now: () => 50,
    createId: () => `t${++id}`,
  });
  return { service, row: () => row };
}

const UNNAMED = { revision: 7, updatedAt: 3, items: [{ id: "u", text: "Unnamed", status: "pending" }] };

describe("named TODO lists: each has its own items and revision", () => {
  it("editing one list leaves the unnamed list and the other named one as they were", async () => {
    const { service, row } = serviceOn({ todos: UNNAMED });
    const first = await service.editList(KEY, "Market stall", [{ text: "Book the stall" }]);
    await service.editList(KEY, "Stall checks", [{ text: "Compare prices" }], { hidden: true });
    await service.editList(KEY, "Stall checks", [{ text: "Compare again" }], { expectedRevision: 1 });

    expect(service.viewList(KEY, "Market stall")).toEqual(first);
    expect(service.viewList(KEY, "Stall checks")).toMatchObject({ revision: 2, items: [{ text: "Compare again" }] });
    expect(row().todos).toBe(UNNAMED);
  });

  it("editing the unnamed list leaves the named ones as they were", async () => {
    const { service, row } = serviceOn();
    await service.editList(KEY, "Market stall", [{ text: "Book the stall" }]);
    const before = row().todoLists;
    await service.edit(KEY, [{ text: "Something else" }]);
    expect(row().todoLists).toBe(before);
  });

  it("checks expectedRevision and item ids against the list the edit names", async () => {
    const { service } = serviceOn({ todos: UNNAMED });
    await service.editList(KEY, "Market stall", [{ text: "Book the stall" }]);

    await expect(service.editList(KEY, "Market stall", [], { expectedRevision: 7 })).rejects.toMatchObject({
      current: { name: "Market stall", revision: 1 },
    });
    await expect(
      service.editList(KEY, "Market stall", [{ id: "u", text: "Unnamed" }], { expectedRevision: 1 }),
    ).rejects.toMatchObject({ unknownIds: ["u"] });
  });

  it("matches a name whatever its case and spacing, and keeps the first spelling", async () => {
    const { service, row } = serviceOn();
    await service.editList(KEY, "  Market   stall ", [{ text: "Book" }]);
    const again = await service.editList(KEY, "MARKET STALL", [{ text: "Book it" }]);
    expect(again).toMatchObject({ name: "Market stall", revision: 2 });
    expect(row().todoLists).toHaveLength(1);
  });

  it("refuses a misspelled name sent with a revision, rather than making a shown list of it", async () => {
    const { service, row } = serviceOn();
    await service.editList(KEY, "Stall checks", [{ text: "Compare" }], { hidden: true });
    await expect(
      service.editList(KEY, "Stall check", [{ text: "Compare" }], { expectedRevision: 1 }),
    ).rejects.toMatchObject({ lists: [{ list: "Stall checks" }] });
    expect(row().todoLists).toHaveLength(1);
  });

  it("refuses an eleventh list and gives the names in use; an existing one can still be edited", async () => {
    const { service } = serviceOn();
    for (let n = 1; n <= MAX_TODO_LISTS; n += 1) {
      await service.editList(KEY, `List ${n}`, []);
    }
    const refusal = service.editList(KEY, "One more", []);
    await expect(refusal).rejects.toThrow(/at most 10 named/);
    await expect(refusal).rejects.toMatchObject({ lists: { length: MAX_TODO_LISTS } });
    await expect(service.editList(KEY, "List 10", [{ text: "Fine" }])).resolves.toMatchObject({ revision: 2 });
  });

  it("refuses an empty name and one over 40 characters", async () => {
    const { service } = serviceOn();
    await expect(service.editList(KEY, "   ", [])).rejects.toThrow(/needs a name/);
    await expect(service.editList(KEY, "x".repeat(41), [])).rejects.toThrow(/at most 40/);
    await expect(service.editList(KEY, "x".repeat(40), [])).resolves.toMatchObject({ revision: 1 });
  });
});

describe("the hidden mark", () => {
  it("sticks when later edits leave it out, and when the list is emptied and used again", async () => {
    const { service } = serviceOn();
    await service.editList(KEY, "Stall checks", [{ text: "Compare" }], { hidden: true });
    expect(await service.editList(KEY, "Stall checks", [])).toMatchObject({ hidden: true, revision: 2 });
    expect(await service.editList(KEY, "stall checks", [{ text: "Again" }])).toMatchObject({
      hidden: true,
      revision: 3,
    });
  });

  it("comes off with hidden: false, and cannot be put on a list the person has seen", async () => {
    const { service } = serviceOn();
    await service.editList(KEY, "Stall checks", [{ text: "Compare" }], { hidden: true });
    expect(await service.editList(KEY, "Stall checks", [], { hidden: false })).toMatchObject({ hidden: false });
    await expect(service.editList(KEY, "Stall checks", [], { hidden: true })).rejects.toThrow(/can't be hidden/);
    expect(service.viewList(KEY, "Stall checks")).toMatchObject({ hidden: false, revision: 2 });
  });

  it("is still on the list a refused edit answers with, when that edit would have shown it", async () => {
    const { service } = serviceOn();
    await service.editList(KEY, "Stall checks", [{ text: "Compare" }], { hidden: true });
    await expect(
      service.editList(KEY, "Stall checks", [], { hidden: false, expectedRevision: 9 }),
    ).rejects.toMatchObject({ current: { hidden: true } });
  });

  it("counts as hidden when the stored mark cannot be read", () => {
    const stored = [
      { name: "A", hidden: false, revision: 1, updatedAt: 1, items: [] },
      { name: "B", hidden: "no", revision: 1, updatedAt: 1, items: [] },
      { name: "C", revision: 1, updatedAt: 1, items: [] },
      { name: "a", hidden: true, revision: 9, updatedAt: 1, items: [] },
      { hidden: false, items: [] },
      "not a list",
    ];
    expect(parseTodoLists(stored).map(({ name, hidden }) => [name, hidden])).toEqual([
      ["A", false],
      ["B", true],
      ["C", true],
    ]);
    expect(parseTodoLists({ name: "A" })).toEqual([]);
  });
});

describe("takeOpenTodoLists: open items pass on list by list", () => {
  const item = (id: string, status: string) => ({ id, text: id, status });
  const stored = [
    { name: "Shown", hidden: false, revision: 4, updatedAt: 1, items: [item("a", "pending"), item("b", "completed")] },
    { name: "Own", hidden: true, revision: 2, updatedAt: 1, items: [item("c", "in_progress")] },
    { name: "Finished", hidden: true, revision: 6, updatedAt: 1, items: [item("d", "completed")] },
  ];

  it("gives the new session each list's open items under its name and mark", () => {
    const split = takeOpenTodoLists(stored, 99);
    expect(split.moved.map(({ id }) => id)).toEqual(["a", "c"]);
    expect(split.taken).toEqual([
      { name: "Shown", hidden: false, revision: 1, updatedAt: 99, items: [item("a", "pending")] },
      { name: "Own", hidden: true, revision: 1, updatedAt: 99, items: [item("c", "in_progress")] },
    ]);
  });

  it("leaves the old session every list, with its history and mark, at a later revision where items left", () => {
    expect(takeOpenTodoLists(stored, 99).kept).toEqual([
      { name: "Shown", hidden: false, revision: 5, updatedAt: 99, items: [item("b", "completed")] },
      { name: "Own", hidden: true, revision: 3, updatedAt: 99, items: [] },
      stored[2],
    ]);
  });

  it("writes nothing when no list has an open item", () => {
    expect(takeOpenTodoLists([stored[2]], 99)).toEqual({ moved: [] });
    expect(takeOpenTodoLists(undefined, 99)).toEqual({ moved: [] });
  });
});
