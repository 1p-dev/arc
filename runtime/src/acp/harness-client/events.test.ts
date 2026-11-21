import { describe, expect, it } from "vitest";
import { CLAUDE_HARNESS, type HarnessDefinition, PI_HARNESS } from "../../canon/harnesses/index.js";
import { HARNESS_STEP_OUTPUT_MAX_CHARS, harnessUpdateEvent } from "./events.js";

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

  it("reads a step's input and its reported output as text, capped, with known secret shapes masked", () => {
    const started = harnessUpdateEvent({
      sessionUpdate: "tool_call",
      toolCallId: "b1",
      title: "Run",
      kind: "execute",
      status: "pending",
      rawInput: { command: "curl -H 'Authorization: Bearer sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' x" }, // secret-scan-ok: a fixture
    });
    expect(started).toMatchObject({ type: "tool_call", toolCallId: "b1" });
    expect((started as { input?: string }).input).toContain("curl");
    expect((started as { input?: string }).input).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");

    const ended = harnessUpdateEvent({
      sessionUpdate: "tool_call_update",
      toolCallId: "b1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "x".repeat(HARNESS_STEP_OUTPUT_MAX_CHARS + 50) } }],
    });
    expect((ended as { output?: string }).output).toHaveLength(HARNESS_STEP_OUTPUT_MAX_CHARS + "\n…(truncated)".length);
  });

  it("marks one of the harness's own subagents by the tool name its definition names, with its prompt as the brief", () => {
    const agent = {
      sessionUpdate: "tool_call",
      toolCallId: "a1",
      title: "Review the parser",
      kind: "think",
      status: "pending",
      rawInput: { description: "Review the parser", prompt: "Read src/parser.ts.", subagent_type: "general-purpose" },
      _meta: { claudeCode: { toolName: "Agent" } },
    };
    expect(harnessUpdateEvent(agent, CLAUDE_HARNESS.acp)).toMatchObject({
      subagent: true,
      input: "Read src/parser.ts.",
    });
    // A think step that is no subagent, and any harness whose definition names none, stays as it was.
    expect(
      harnessUpdateEvent({ ...agent, _meta: { claudeCode: { toolName: "Think" } } }, CLAUDE_HARNESS.acp),
    ).not.toHaveProperty("subagent");
    expect(harnessUpdateEvent(agent, (PI_HARNESS as HarnessDefinition).acp)).not.toHaveProperty("subagent");
    expect(harnessUpdateEvent(agent)).not.toHaveProperty("subagent");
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
