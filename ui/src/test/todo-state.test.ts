import { describe, expect, it } from "vitest";

import { parseTodoToolResult } from "@/components/chat/todo-state";

describe("parseTodoToolResult", () => {
  it("reads the structured tool result", () => {
    expect(
      parseTodoToolResult({
        status: "ok",
        revision: 2,
        updatedAt: 123,
        items: [{ id: "a", text: "Ship it", status: "in_progress" }],
      }),
    ).toEqual({
      revision: 2,
      updatedAt: 123,
      items: [{ id: "a", text: "Ship it", status: "in_progress" }],
    });
  });

  it("unwraps a text content tool envelope", () => {
    const result = {
      content: [{ type: "text", text: JSON.stringify({ status: "ok", revision: 0, items: [] }) }],
    };
    expect(parseTodoToolResult(result)).toEqual({ revision: 0, updatedAt: null, items: [] });
  });

  it("preserves the reason for a failed item", () => {
    expect(
      parseTodoToolResult({
        status: "ok",
        revision: 1,
        items: [{ id: "a", text: "Publish", status: "failed", reason: "Registry unavailable" }],
      }),
    ).toMatchObject({
      items: [
        { id: "a", text: "Publish", status: "failed", reason: "Registry unavailable" },
      ],
    });
    expect(
      parseTodoToolResult({
        status: "ok",
        items: [{ id: "a", text: "Publish", status: "failed" }],
      }),
    ).toBeNull();
  });

  it("keeps an item's detail, and draws an item whose detail is unusable as a plain line", () => {
    expect(
      parseTodoToolResult({
        status: "ok",
        revision: 1,
        items: [
          { id: "a", text: "Share it", status: "pending", detail: "  Await approval first.\n" },
          { id: "b", text: "Tell them", status: "pending", detail: 42 },
          { id: "c", text: "Tidy up", status: "pending", detail: "   " },
        ],
      })?.items,
    ).toEqual([
      { id: "a", text: "Share it", status: "pending", detail: "Await approval first." },
      { id: "b", text: "Tell them", status: "pending" },
      { id: "c", text: "Tidy up", status: "pending" },
    ]);
  });

  it("rejects error and malformed results", () => {
    expect(parseTodoToolResult({ status: "error", items: [] })).toBeNull();
    expect(parseTodoToolResult({ status: "ok", items: [{ id: "a" }] })).toBeNull();
  });
});
