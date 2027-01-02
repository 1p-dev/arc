import { describe, expect, it } from "vitest";

import { readTodoCallList } from "@/components/chat/todo-state";
import { todoCallRenderKey } from "@/components/chat/todo-visibility";
import { buildReplySegments, visibleReplySegments } from "@/components/assistant-ui/thread/reply-segments";

const items = [{ id: "a", text: "Compare the pitch fee", status: "pending" }];
const HIDDEN = { status: "ok", action: "edit", hiddenList: { list: "Stall checks", revision: 1, updatedAt: 1, items } };
const shown = (list: string) => ({ status: "ok", action: "edit", list, revision: 1, updatedAt: 1, items });

type Part = Record<string, unknown>;
const call = (toolCallId: string, args: unknown, result?: unknown): Part => ({
  type: "tool-call",
  toolName: "todo",
  toolCallId,
  args,
  result,
});
const segmentsOf = (content: Part[], isRunning = false) =>
  buildReplySegments(content as never, { messageId: "m", isRunning });

describe("which list a todo call worked on", () => {
  it("is the unnamed one for a call with no list, running or done, as before", () => {
    expect(readTodoCallList({ action: "edit" }, undefined)).toEqual({ kind: "unnamed" });
    expect(readTodoCallList({ action: "view" }, { status: "ok", items })).toEqual({ kind: "unnamed" });
    expect(readTodoCallList({}, {})).toEqual({ kind: "unnamed" });
  });

  it("is a shown one only once the result says so, by the name the result gives", () => {
    expect(readTodoCallList({ list: "market stall" }, undefined)).toEqual({ kind: "unknown" });
    expect(readTodoCallList({ list: "market stall" }, JSON.stringify(shown("Market stall")))).toEqual({
      kind: "shown",
      name: "Market stall",
    });
  });

  it("is hidden whenever the result carries a hidden list, a refused edit's included", () => {
    const hidden = { kind: "hidden", name: "Stall checks", state: { revision: 1, updatedAt: 1, items } };
    expect(readTodoCallList({ list: "Stall checks" }, HIDDEN)).toEqual(hidden);
    expect(readTodoCallList(undefined, JSON.stringify(HIDDEN))).toEqual(hidden);
    expect(readTodoCallList({ list: "x" }, { status: "error", current: HIDDEN })).toEqual(hidden);
  });

  it("is unknown when a named call's result is missing, cut short or not a list", () => {
    for (const result of ["", '{"status":"ok","hiddenLi', { type: "tool-result-omission" }, { status: "error" }]) {
      expect(readTodoCallList({ list: "Stall checks" }, result)).toEqual({ kind: "unknown" });
    }
    expect(readTodoCallList(undefined, { status: "ok", hiddenList: "damaged" })).toEqual({ kind: "unknown" });
    // A viewer who joined during the call: neither its arguments nor its result.
    expect(readTodoCallList(undefined, "")).toEqual({ kind: "unknown" });
  });
});

describe("todo lists among a reply's segments", () => {
  it("draws nothing for a hidden list, nor for a named one while its call runs", () => {
    expect(segmentsOf([call("h", { list: "Stall checks" }, HIDDEN)])).toEqual([]);
    expect(segmentsOf([call("n", { list: "Stall checks" })], true)).toEqual([]);
  });

  it("draws the unnamed list at once while its call runs, as before", () => {
    expect(segmentsOf([call("u", { action: "edit" })], true)).toEqual([
      { kind: "todo", key: "todo:u", renderKey: todoCallRenderKey("m", "u", 0), toolCallId: "u", result: undefined, isRunning: true },
    ]);
  });

  it("asks for no rule around a hidden list between two messages of a reply", () => {
    const text = (value: string, messageStart = false) => ({ type: "text", text: value, ...(messageStart ? { messageStart } : {}) });
    const segments = segmentsOf([text("Done."), { ...call("h", {}, HIDDEN), messageStart: true }]);
    expect(segments.map(({ kind }) => kind)).toEqual(["text"]);
  });

  it("stands two shown lists side by side in the order they changed, with no rule between them", () => {
    const segments = segmentsOf([
      { type: "text", text: "Both are under way." },
      call("a1", { list: "A" }, shown("A")),
      { ...call("b1", { list: "B" }, shown("B")), messageStart: true },
      { ...call("a2", { list: "A" }, shown("A")), messageStart: true },
      { type: "text", text: "More soon.", messageStart: true },
    ]);
    const latest = new Set([todoCallRenderKey("m", "b1", 1), todoCallRenderKey("m", "a2", 2)]);
    const drawn = visibleReplySegments(segments, latest);
    expect(drawn.map((segment) => (segment.kind === "todo" ? segment.list : segment.kind))).toEqual([
      "text",
      "divider",
      "B",
      "A",
      "divider",
      "text",
    ]);
  });
});
