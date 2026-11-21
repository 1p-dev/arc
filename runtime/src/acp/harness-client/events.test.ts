import { describe, expect, it } from "vitest";
import { harnessUpdateEvent } from "./events.js";

describe("harnessUpdateEvent", () => {
  it("streams a message chunk as output and a thought chunk as thought", () => {
    expect(harnessUpdateEvent({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } })).toEqual(
      { type: "text_delta", text: "hi", stream: "output", tag: "agent_message_chunk" },
    );
    expect(
      harnessUpdateEvent({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hmm" } }),
    ).toEqual({ type: "text_delta", text: "hmm", stream: "thought", tag: "agent_thought_chunk" });
  });

  it("keeps a tool call's id, status, title and kind", () => {
    expect(
      harnessUpdateEvent({
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        title: "Read file",
        status: "completed",
        kind: "read",
      }),
    ).toEqual({
      type: "tool_call",
      text: "Read file (completed)",
      tag: "tool_call_update",
      toolCallId: "t1",
      status: "completed",
      title: "Read file",
      kind: "read",
    });
  });

  it("reports usage with its numbers", () => {
    expect(harnessUpdateEvent({ sessionUpdate: "usage_update", used: 10, size: 200 })).toEqual({
      type: "status",
      text: "usage updated: 10/200",
      tag: "usage_update",
      used: 10,
      size: 200,
    });
  });

  it("maps nothing for a replayed user message, an image chunk or an update kind it does not know", () => {
    expect(harnessUpdateEvent({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "x" } })).toBe(
      undefined,
    );
    expect(harnessUpdateEvent({ sessionUpdate: "agent_message_chunk", content: { type: "image", data: "x" } })).toBe(
      undefined,
    );
    expect(harnessUpdateEvent({ sessionUpdate: "some_future_update", whatever: true })).toBe(undefined);
    expect(harnessUpdateEvent("not an object")).toBe(undefined);
  });

  it("says a mode change as a status", () => {
    expect(harnessUpdateEvent({ sessionUpdate: "current_mode_update", currentModeId: "plan" })).toEqual({
      type: "status",
      text: "mode updated: plan",
      tag: "current_mode_update",
    });
  });
});
