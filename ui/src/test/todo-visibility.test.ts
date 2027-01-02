import { describe, expect, it } from "vitest";

import {
  findLatestTodoCall,
  findLatestTodoCallRenderKeys,
  joinTodoCallRenderKeys,
  splitTodoCallRenderKeys,
  todoCallRenderKey,
} from "@/components/chat/todo-visibility";

describe("latest todo visibility", () => {
  it("selects the last todo call without modifying transcript messages", () => {
    const messages = [
      {
        id: "assistant-1",
        content: [
          { type: "tool-call", toolName: "todo", toolCallId: "todo-view" },
          { type: "text", text: "Preparing the list." },
        ],
      },
      {
        id: "assistant-2",
        content: [
          { type: "tool-call", toolName: "context_search", toolCallId: "search-1" },
          { type: "tool-call", toolName: "todo", toolCallId: "todo-edit-1" },
          { type: "tool-call", toolName: "todo", toolCallId: "todo-edit-2" },
        ],
      },
    ] as const;
    const before = JSON.stringify(messages);

    expect(findLatestTodoCallRenderKeys(messages)).toEqual([todoCallRenderKey("assistant-2", "todo-edit-2", 1)]);
    expect(JSON.stringify(messages)).toBe(before);
  });

  it("keeps the latest selection stable when older history is prepended", () => {
    const latest = {
      id: "assistant-latest",
      content: [{ type: "tool-call", toolName: "todo", toolCallId: "todo-latest" }],
    } as const;

    expect(findLatestTodoCallRenderKeys([latest])).toEqual(
      findLatestTodoCallRenderKeys([
        {
          id: "assistant-older",
          content: [{ type: "tool-call", toolName: "todo", toolCallId: "todo-older" }],
        },
        latest,
      ]),
    );
  });

  const todo = (toolCallId: string, args: unknown, result?: unknown) => ({
    type: "tool-call",
    toolName: "todo",
    toolCallId,
    args,
    result: result === undefined ? undefined : JSON.stringify(result),
  });
  const shown = (list: string) => ({ status: "ok", list, revision: 1, items: [] });

  it("picks the newest call of each list, each where it last changed", () => {
    const messages = [
      { id: "m1", content: [todo("a1", { list: "A" }, shown("A")), todo("u1", {}, { status: "ok", items: [] })] },
      { id: "m2", content: [todo("b1", { list: "B" }, shown("B")), todo("a2", { list: "a" }, shown("A"))] },
      { id: "m3", content: [todo("b2", { list: "B" }, shown("B"))] },
    ];
    expect(new Set(findLatestTodoCallRenderKeys(messages))).toEqual(
      new Set([
        todoCallRenderKey("m1", "u1", 1),
        todoCallRenderKey("m2", "a2", 1),
        todoCallRenderKey("m3", "b2", 0),
      ]),
    );
  });

  it("keeps the drawn version while a named list's next call is running, refused or hidden", () => {
    const first = { id: "m1", content: [todo("a1", { list: "A" }, shown("A"))] };
    const drawn = [todoCallRenderKey("m1", "a1", 0)];
    const hidden = { status: "ok", hiddenList: { list: "Own", revision: 1, items: [] } };
    for (const next of [
      todo("a2", { list: "A" }),
      todo("a2", { list: "A" }, { status: "error", error: "revision_conflict", current: shown("A") }),
      todo("o1", { list: "Own", hidden: true }, hidden),
    ]) {
      expect(findLatestTodoCallRenderKeys([first, { id: "m2", content: [next] }])).toEqual(drawn);
    }
  });

  it("keeps a moved list at the call it was moved from, and draws nothing for its later calls", () => {
    const messages = [
      { id: "m1", content: [todo("a1", { list: "A" }, shown("A")), todo("u1", {}, { status: "ok", items: [] })] },
      { id: "m2", content: [todo("a2", { list: "A" }, shown("A")), todo("u2", {}, { status: "ok", items: [] })] },
    ];
    const newestUnnamed = todoCallRenderKey("m2", "u2", 1);
    expect(new Set(findLatestTodoCallRenderKeys(messages, new Map([["A", "a1"]])))).toEqual(
      new Set([todoCallRenderKey("m1", "a1", 0), newestUnnamed]),
    );
    // The call it was moved from is not loaded, or no call of this chat: the line is at the oldest that is, and stays there.
    const atOldest = new Set([todoCallRenderKey("m1", "a1", 0), newestUnnamed]);
    expect(new Set(findLatestTodoCallRenderKeys(messages, new Map([["A", "a0"]])))).toEqual(atOldest);
    const later = [...messages, { id: "m3", content: [todo("a3", { list: "A" }, shown("A"))] }];
    expect(new Set(findLatestTodoCallRenderKeys(later, new Map([["A", "a0"]])))).toEqual(atOldest);
    // Back in the chat, it is where its newest call is.
    expect(new Set(findLatestTodoCallRenderKeys(messages))).toEqual(new Set([todoCallRenderKey("m2", "a2", 0), newestUnnamed]));
  });

  it("hands a list shown elsewhere the newest call of that list alone", () => {
    const messages = [
      { id: "m1", content: [todo("a1", { list: "A" }, shown("A")), todo("u1", {}, { status: "ok", items: [] })] },
      { id: "m2", content: [todo("a2", { list: "A" }, shown("A")), todo("b1", { list: "B" }, shown("B"))] },
    ];
    expect(findLatestTodoCall(messages, "A")?.toolCallId).toBe("a2");
    expect(findLatestTodoCall(messages, "")?.toolCallId).toBe("u1");
    expect(findLatestTodoCall(messages, "C")).toBeNull();
  });

  it("carries the keys through one string and back, for a selector that compares by value", () => {
    const keys = [todoCallRenderKey("m\n1", "a", 0), todoCallRenderKey("m2", undefined, 3)];
    expect([...splitTodoCallRenderKeys(joinTodoCallRenderKeys(keys))]).toEqual(keys);
    expect(splitTodoCallRenderKeys(joinTodoCallRenderKeys([])).size).toBe(0);
  });
});
