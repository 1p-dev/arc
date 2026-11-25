import { describe, expect, it } from "vitest";
import { ToolCallsInFlight } from "./tool-calls-in-flight.js";

describe("the running turn's tool calls that have not finished", () => {
  it("counts a call from its start until it completes or fails", () => {
    const calls = new ToolCallsInFlight();
    calls.heard({ sessionUpdate: "tool_call", toolCallId: "a", status: "pending" });
    calls.heard({ sessionUpdate: "tool_call", toolCallId: "b", status: "in_progress" });
    calls.heard({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "in_progress", title: "Read notes.md" });
    expect(calls.count).toBe(2);
    expect(calls.titles).toEqual(["Read notes.md", "a tool call"]);
    calls.heard({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed" });
    calls.heard({ sessionUpdate: "tool_call_update", toolCallId: "b", status: "failed" });
    expect(calls.count).toBe(0);
  });

  it("never counts a call that arrives already finished, an update for a call it never saw, or other updates", () => {
    const calls = new ToolCallsInFlight();
    calls.heard({ sessionUpdate: "tool_call", toolCallId: "a", status: "completed" });
    calls.heard({ sessionUpdate: "tool_call_update", toolCallId: "z", status: "in_progress" });
    calls.heard({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } });
    calls.heard(null);
    expect(calls.count).toBe(0);
  });

  it("starts each turn with none", () => {
    const calls = new ToolCallsInFlight();
    calls.heard({ sessionUpdate: "tool_call", toolCallId: "a" });
    calls.clear();
    expect(calls.count).toBe(0);
  });
});
