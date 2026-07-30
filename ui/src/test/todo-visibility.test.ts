import { describe, expect, it } from "vitest";

import {
  findLatestTodoCallRenderKey,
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

    expect(findLatestTodoCallRenderKey(messages)).toBe(
      todoCallRenderKey("assistant-2", "todo-edit-2", 1),
    );
    expect(JSON.stringify(messages)).toBe(before);
  });

  it("keeps the latest selection stable when older history is prepended", () => {
    const latest = {
      id: "assistant-latest",
      content: [{ type: "tool-call", toolName: "todo", toolCallId: "todo-latest" }],
    } as const;

    expect(findLatestTodoCallRenderKey([latest])).toBe(
      findLatestTodoCallRenderKey([
        {
          id: "assistant-older",
          content: [{ type: "tool-call", toolName: "todo", toolCallId: "todo-older" }],
        },
        latest,
      ]),
    );
  });
});
