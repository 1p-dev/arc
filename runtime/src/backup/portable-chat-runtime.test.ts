import { describe, expect, it } from "vitest";
import { portableChatRuntime } from "./portable-chat-runtime.js";

describe("the runtime fields a chat takes with it", () => {
  it("carries the fast mode switch with the mark that makes it count", () => {
    const carried = { fastMode: true, fastModeCostShown: true as const };
    expect(portableChatRuntime({ sessionId: "s1", updatedAt: 1, ...carried })).toEqual(carried);
  });

  it("carries the unnamed TODO list and the named ones, the hidden mark with them", () => {
    const items = [{ id: "a", text: "Compare prices", status: "pending" }];
    const carried = {
      todos: { revision: 1, updatedAt: 1, items },
      todoLists: [{ name: "Own", hidden: true, revision: 2, updatedAt: 1, items }],
    };
    expect(portableChatRuntime({ sessionId: "s1", updatedAt: 1, ...carried })).toEqual(carried);
  });
});
