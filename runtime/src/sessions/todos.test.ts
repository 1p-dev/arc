import { describe, expect, it } from "vitest";
import { takeOpenTodos } from "./todos.js";

/**
 * A replacement takes its position's open todo items (Frank, 2026-11-17): the
 * protocol keeps what waits on a session on its todo list, so a replacement
 * that did not get them lost exactly that (test 3 of the Arc protocol).
 */
describe("takeOpenTodos: the open items go, the history stays", () => {
  const stored = {
    revision: 4,
    updatedAt: 10,
    items: [
      { id: "a", text: "Ask the operator about the logo", status: "pending", detail: "They owe an answer." },
      { id: "b", text: "Draft the plan", status: "completed" },
      { id: "c", text: "Review the worker's result", status: "in_progress" },
      { id: "d", text: "Book the room", status: "failed", reason: "No room free." },
    ],
  };

  it("moves pending and in-progress items as they stand, detail and status kept", () => {
    const split = takeOpenTodos(stored, 99);

    expect(split.moved.map((item) => item.id)).toEqual(["a", "c"]);
    expect(split.taken).toEqual({
      revision: 1,
      updatedAt: 99,
      items: [
        { id: "a", text: "Ask the operator about the logo", status: "pending", detail: "They owe an answer." },
        { id: "c", text: "Review the worker's result", status: "in_progress" },
      ],
    });
  });

  it("leaves the old list its finished and failed items, at a later revision so a stale edit is refused", () => {
    const split = takeOpenTodos(stored, 99);

    expect(split.kept).toEqual({
      revision: 5,
      updatedAt: 99,
      items: [
        { id: "b", text: "Draft the plan", status: "completed" },
        { id: "d", text: "Book the room", status: "failed", reason: "No room free." },
      ],
    });
  });

  it.each([
    ["no list", undefined],
    [
      "a list with nothing open",
      { revision: 2, updatedAt: 1, items: [{ id: "b", text: "Done", status: "completed" }] },
    ],
    ["a list that cannot be read", "not a list"],
  ])("writes nothing for %s", (_case, value) => {
    expect(takeOpenTodos(value, 99)).toEqual({ moved: [] });
  });
});
