import { describe, expect, it } from "vitest";
import { CLAUDE_HARNESS, GEMINI_HARNESS, type HarnessDefinition } from "../../canon/harnesses/index.js";
import { ARC_SUBAGENT_STEP_META, HARNESS_STEP_OUTPUT_MAX_CHARS, harnessUpdateEvent } from "./events.js";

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

  it("masks a hostile step output in bounded time, over its head only, and still caps it", () => {
    // Whatever the harness read (a web page, a file): BEGINs that never end once took one pass each (review L1).
    const started = performance.now();
    const ended = harnessUpdateEvent({
      sessionUpdate: "tool_call_update",
      toolCallId: "h1",
      status: "completed",
      rawOutput: "-----BEGIN A-----".repeat(200_000),
    }) as { output?: string };
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(ended.output?.length).toBeLessThanOrEqual(HARNESS_STEP_OUTPUT_MAX_CHARS + "\n…(truncated)".length);
    expect(ended.output?.endsWith("\n…(truncated)")).toBe(true);
  });

  it("masks a PEM block that starts before the cap and ends past it whole", () => {
    const pem = ["-----BEGIN PRIVATE KEY-----", "Q".repeat(3_000), "-----END PRIVATE KEY-----"].join("\n"); // secret-scan-ok: a fixture
    const ended = harnessUpdateEvent({
      sessionUpdate: "tool_call_update",
      toolCallId: "h2",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: `${"x ".repeat(3_500)}${pem}` } }],
    }) as { output?: string };
    expect(ended.output).not.toContain("Q".repeat(16));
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
    expect(harnessUpdateEvent(agent, (GEMINI_HARNESS as HarnessDefinition).acp)).not.toHaveProperty("subagent");
    expect(harnessUpdateEvent(agent)).not.toHaveProperty("subagent");
  });

  it("leaves out of a subagent's report the blocks its definition names, and nothing of any other step", () => {
    const report = "<tools-used-before-summary>Bash, Read</tools-used-before-summary>\n\nTwo bugs in the parser.";
    const agentDone = {
      sessionUpdate: "tool_call_update",
      toolCallId: "a1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: report } }],
      _meta: { claudeCode: { toolName: "Agent" } },
    };
    expect(harnessUpdateEvent(agentDone, CLAUDE_HARNESS.acp)).toMatchObject({
      subagent: true,
      output: "Two bugs in the parser.",
    });
    // The step Arc makes from a subagent session's report (`subagent-sessions.ts`) leaves it out too.
    expect(
      harnessUpdateEvent({ ...agentDone, _meta: { [ARC_SUBAGENT_STEP_META]: true } }, CLAUDE_HARNESS.acp),
    ).toMatchObject({ output: "Two bugs in the parser." });
    // Any other step keeps its text as it came, and so does a subagent of a harness whose definition names no tags.
    expect(
      harnessUpdateEvent({ ...agentDone, _meta: { claudeCode: { toolName: "Bash" } } }, CLAUDE_HARNESS.acp),
    ).toMatchObject({ output: report });
    expect(
      harnessUpdateEvent(agentDone, { subagentTools: { metaField: "claudeCode.toolName", names: ["Agent"] } }),
    ).toMatchObject({ subagent: true, output: report });
  });

  describe("the tags a definition names, removed by shared code", () => {
    const facts = { subagentTools: { metaField: "x.tool", names: ["spawn"], stripTags: ["notes"] } };
    const reported = (text: string) =>
      (
        harnessUpdateEvent(
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "s1",
            status: "completed",
            content: [{ type: "content", content: { type: "text", text } }],
            _meta: { x: { tool: "spawn" } },
          },
          facts,
        ) as { output?: string }
      ).output;

    it("removes every block of them, with attributes or across lines, and the space after each", () => {
      expect(reported('<notes>a</notes> Done. <notes kind="x">b\nc</notes>\nEnd.')).toBe("Done. End.");
    });

    it("keeps a longer tag that starts with the name, and a block that never closes", () => {
      expect(reported("<notesy>kept</notesy> Done.")).toBe("<notesy>kept</notesy> Done.");
      expect(reported("Done. <notes>never closed")).toBe("Done. <notes>never closed");
    });

    it("reads a report full of blocks that never close in one pass, not one pass per block", () => {
      // Quadratic work over this would run for minutes and fail the test's time limit.
      const hostile = "<notes>".repeat(100_000) + "<notesx>".repeat(100_000);
      expect(reported(hostile)?.startsWith("<notes><notes>")).toBe(true);
      expect(reported("<notesx>".repeat(200_000))?.startsWith("<notesx><notesx>")).toBe(true);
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
