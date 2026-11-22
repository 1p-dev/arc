import { describe, expect, it } from "vitest";
import type { AcpRuntimeEvent } from "../acp/runtime/types.js";
import { type AcpTurnAgentEvent, createAcpTurnTranscript, harnessToolName } from "./acp-turn-transcript.js";

function harnessTurn() {
  const written: Array<Record<string, unknown>> = [];
  const live: AcpTurnAgentEvent[] = [];
  const turn = createAcpTurnTranscript({
    append: (message) => written.push(message),
    emit: (event) => live.push(event),
    now: () => 1_000,
  });
  const feed = (...events: AcpRuntimeEvent[]) => {
    for (const event of events) {
      turn.onEvent(event);
    }
  };
  return { turn, written, live, feed };
}

const text = (value: string): AcpRuntimeEvent => ({ type: "text_delta", text: value, stream: "output" });
const thought = (value: string): AcpRuntimeEvent => ({ type: "text_delta", text: value, stream: "thought" });
const tool = (toolCallId: string | undefined, status: string, title = "Read src/app.ts"): AcpRuntimeEvent => ({
  type: "tool_call",
  text: `${title} (${status})`,
  title,
  status,
  kind: "read",
  ...(toolCallId ? { toolCallId } : {}),
});

describe("an ACP harness turn in its transcript", () => {
  it("writes the user message when the turn starts, before the harness says anything", () => {
    const { turn, written } = harnessTurn();
    turn.begin({ role: "user", content: "fix the build", timestamp: 1 });
    expect(written).toEqual([{ role: "user", content: "fix the build", timestamp: 1 }]);
  });

  it("writes each step as the harness reports it: thinking and text, then the call beside its result", () => {
    const { turn, written, feed } = harnessTurn();
    feed(thought("The build fails in app.ts."), text("I'll read it."), tool("t1", "pending"));
    // The call ends the message so far, which is written at once.
    expect(written).toEqual([
      expect.objectContaining({
        role: "assistant",
        stopReason: "stop",
        content: [
          { type: "thinking", thinking: "The build fails in app.ts." },
          { type: "text", text: "I'll read it." },
        ],
      }),
    ]);
    feed(tool("t1", "in_progress"));
    expect(written).toHaveLength(1);
    feed(tool("t1", "completed"));
    expect(written.slice(1)).toEqual([
      expect.objectContaining({
        role: "assistant",
        stopReason: "toolUse",
        content: [
          { type: "toolCall", id: "t1", name: "harness_read", arguments: { title: "Read src/app.ts", kind: "read" } },
        ],
      }),
      expect.objectContaining({ role: "toolResult", toolCallId: "t1", toolName: "harness_read", isError: false }),
    ]);
    feed(text("Fixed."), { type: "done", stopReason: "end_turn" });
    turn.finish();
    expect(written[3]).toMatchObject({
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Fixed." }],
    });
    expect(turn.finalText()).toBe("I'll read it.\n\nFixed.");
  });

  it("writes calls the harness runs at once each beside its own result, in the order they finish", () => {
    const { written, feed } = harnessTurn();
    feed(tool("a", "pending", "Read a.ts"), tool("b", "pending", "Read b.ts"), tool("b", "completed", "Read b.ts"));
    feed(tool("a", "completed", "Read a.ts"));
    const ids = written.map((message) =>
      message.role === "toolResult"
        ? `result ${String(message.toolCallId)}`
        : `call ${String((message.content as Array<{ id?: string }>)[0]?.id)}`,
    );
    expect(ids).toEqual(["call b", "result b", "call a", "result a"]);
  });

  it("streams thinking on the thinking stream and tool steps on the tool stream, as an embedded run does", () => {
    const { live, feed } = harnessTurn();
    feed(thought("Look at "), thought("the logs."), tool("t1", "pending"), tool("t1", "failed"));
    expect(live).toEqual([
      { stream: "thinking", data: { text: "Look at ", delta: "Look at " } },
      { stream: "thinking", data: { text: "Look at the logs.", delta: "the logs." } },
      {
        stream: "tool",
        data: { phase: "start", name: "harness_read", toolCallId: "t1", args: { title: "Read src/app.ts" } },
      },
      { stream: "tool", data: { phase: "result", name: "harness_read", toolCallId: "t1", isError: true } },
    ]);
  });

  it("takes a resent whole thought as the thought so far, not a second copy", () => {
    const { turn, written, feed } = harnessTurn();
    feed(thought("Plan: "), thought("Plan: read, then fix."));
    turn.finish();
    expect(written[0]).toMatchObject({ content: [{ type: "thinking", thinking: "Plan: read, then fix." }] });
  });

  it("restarts the live text after a call while the delta keeps the whole turn's separator for the parent relay", () => {
    const { live, feed } = harnessTurn();
    feed(text("Running it."), tool("t1", "completed"), text("Done."));
    const assistant = live.filter((event) => event.stream === "assistant").map((event) => event.data);
    expect(assistant).toEqual([
      { text: "Running it.", delta: "Running it." },
      { text: "Done.", delta: "\n\nDone." },
    ]);
  });

  it("starts a new message when the harness thinks again after its text, so the order reads as it happened", () => {
    const { turn, written, feed } = harnessTurn();
    feed(text("First."), thought("Now the second part."), text("Second."));
    turn.finish();
    expect(written.map((message) => message.content)).toEqual([
      [{ type: "text", text: "First." }],
      [
        { type: "thinking", thinking: "Now the second part." },
        { type: "text", text: "Second." },
      ],
    ]);
  });

  it("closes a call the harness never finished, saying the turn was stopped when it was", () => {
    const stopped = harnessTurn();
    stopped.feed(tool("t1", "in_progress", "Run tests"));
    stopped.turn.finish({ interrupted: true });
    expect(stopped.written.at(-1)).toMatchObject({
      role: "toolResult",
      toolCallId: "t1",
      isError: false,
      content: [{ type: "text", text: "Run tests (stopped with the turn)" }],
    });

    const ended = harnessTurn();
    ended.feed(tool("t1", "in_progress", "Run tests"));
    ended.turn.finish();
    expect(ended.written.at(-1)).toMatchObject({ content: [{ type: "text", text: "Run tests (no result reported)" }] });
  });

  it("gives a call with no id its own, and writes its result at once when it arrives finished", () => {
    const { written, feed } = harnessTurn();
    feed(tool(undefined, "completed", "Search the repo"), tool(undefined, "completed", "Search again"));
    expect(written.map((message) => message.role)).toEqual(["assistant", "toolResult", "assistant", "toolResult"]);
    expect(written[1]).toMatchObject({ toolCallId: "acp-tool-1" });
    expect(written[3]).toMatchObject({ toolCallId: "acp-tool-2" });
  });

  it("writes nothing for status, plan and usage updates, which only end the text segment", () => {
    const { turn, written, feed } = harnessTurn();
    feed(text("One"), { type: "status", text: "usage updated: 1/2", tag: "usage_update" }, text("Two"));
    turn.finish();
    expect(written).toEqual([expect.objectContaining({ content: [{ type: "text", text: "One\n\nTwo" }] })]);
    expect(turn.finalText()).toBe("One\n\nTwo");
  });

  it("writes a think call as a thinking entry with its title, not as a tool call", () => {
    const { turn, written, live, feed } = harnessTurn();
    const think = (status: string, id = "g1"): AcpRuntimeEvent => ({
      type: "tool_call",
      text: `Guardian Review (${status})`,
      title: "Guardian Review",
      status,
      kind: "think",
      toolCallId: id,
    });
    feed(think("pending"), think("in_progress"), think("completed"), text("Looks fine."));
    turn.finish();
    expect(written).toEqual([
      expect.objectContaining({
        role: "assistant",
        stopReason: "stop",
        content: [
          { type: "thinking", thinking: "Guardian Review" },
          { type: "text", text: "Looks fine." },
        ],
      }),
    ]);
    expect(live.filter((event) => event.stream === "tool")).toEqual([]);
    expect(live[0]).toEqual({ stream: "thinking", data: { text: "Guardian Review", delta: "Guardian Review" } });
  });

  // Frank, 21 Nov: a harness step read "tool call (completed)", nothing more. Its input and what it reported are its own.
  it("writes what a step was called with in its arguments, and what it reported as its result", () => {
    const { written, feed } = harnessTurn();
    feed(
      {
        type: "tool_call",
        text: "Run tests",
        title: "Run tests",
        status: "pending",
        kind: "execute",
        toolCallId: "b1",
        input: '{"command":"pnpm test"}',
      },
      {
        type: "tool_call",
        text: "Run tests (completed)",
        title: "Run tests",
        status: "completed",
        kind: "execute",
        toolCallId: "b1",
        output: "12 passed",
      },
    );
    expect(written).toEqual([
      expect.objectContaining({
        content: [
          {
            type: "toolCall",
            id: "b1",
            name: "harness_execute",
            arguments: { title: "Run tests", kind: "execute", input: '{"command":"pnpm test"}' },
          },
        ],
      }),
      expect.objectContaining({ role: "toolResult", toolCallId: "b1", content: [{ type: "text", text: "12 passed" }] }),
    ]);
  });

  // Frank, 21 Nov: a harness's own subagents show as Arc's own helpers do, with their brief and their result. Claude
  // Code sends its Agent tool with the ACP kind `think`, which would otherwise fold it into the thinking.
  it("writes one of the harness's own subagents as a step with its brief and its report, not as thinking", () => {
    const { written, live, feed } = harnessTurn();
    const agent = (status: string, extra: Partial<AcpRuntimeEvent> = {}): AcpRuntimeEvent =>
      ({
        type: "tool_call",
        text: `Review the parser (${status})`,
        title: "Review the parser",
        status,
        kind: "think",
        toolCallId: "a1",
        ...extra,
      }) as AcpRuntimeEvent;
    feed(
      agent("pending", { subagent: true, input: "Read src/parser.ts and list the bugs." }),
      // Its later updates need not say again that it is a subagent.
      agent("completed", { output: "Two bugs: an off-by-one and a missing escape." }),
    );
    expect(written).toEqual([
      expect.objectContaining({
        content: [
          {
            type: "toolCall",
            id: "a1",
            name: "harness_subagent",
            arguments: { title: "Review the parser", brief: "Read src/parser.ts and list the bugs." },
          },
        ],
      }),
      expect.objectContaining({
        role: "toolResult",
        toolName: "harness_subagent",
        content: [{ type: "text", text: "Two bugs: an off-by-one and a missing escape." }],
      }),
    ]);
    expect(live.filter((event) => event.stream === "thinking")).toEqual([]);
  });

  it("joins a think call to the thinking before it, and a second think call after it", () => {
    const { turn, written, feed } = harnessTurn();
    feed(thought("Checking the diff."));
    feed({ type: "tool_call", text: "Second look", title: "Second look", status: "completed", kind: "think" });
    turn.finish();
    expect(written).toEqual([
      expect.objectContaining({ content: [{ type: "thinking", thinking: "Checking the diff.\n\nSecond look" }] }),
    ]);
  });

  it("says whether the turn left anything to read, so a blank turn is not passed off as a reply", () => {
    const blank = harnessTurn();
    blank.feed(
      { type: "status", text: "usage updated: 1/2", tag: "usage_update" },
      { type: "done", stopReason: "end_turn" },
    );
    blank.turn.finish();
    expect(blank.turn.hasOutput()).toBe(false);

    const thinkingOnly = harnessTurn();
    thinkingOnly.feed(thought("Hmm."));
    thinkingOnly.turn.finish();
    expect(thinkingOnly.turn.hasOutput()).toBe(true);

    const stepOnly = harnessTurn();
    stepOnly.feed(tool("t1", "completed"));
    stepOnly.turn.finish();
    expect(stepOnly.turn.hasOutput()).toBe(true);

    const textOnly = harnessTurn();
    textOnly.feed(text("Done."));
    expect(textOnly.turn.hasOutput()).toBe(true);

    // A deliberate silence (the whole reply is NO_REPLY) is not a blank turn.
    const silent = harnessTurn();
    silent.feed(text("NO_"), text("REPLY"));
    expect(silent.turn.hasOutput()).toBe(true);

    // A reply cut off inside the token is.
    const cutOff = harnessTurn();
    cutOff.feed(text("NO_RE"));
    expect(cutOff.turn.hasOutput()).toBe(false);
  });

  it("names a harness tool as a transcript identifier, from its kind", () => {
    expect(harnessToolName("read")).toBe("harness_read");
    expect(harnessToolName(" Execute ")).toBe("harness_execute");
    expect(harnessToolName("switch mode!")).toBe("harness_switch_mode");
    expect(harnessToolName(undefined)).toBe("harness_tool");
    expect(harnessToolName("../../etc")).toBe("harness_etc");
    expect(harnessToolName("x".repeat(100))).toMatch(/^harness_x{40}$/);
  });
});
