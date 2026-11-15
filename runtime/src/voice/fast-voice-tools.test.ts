import { describe, expect, it, vi } from "vitest";
import { FAST_VOICE_TOOLS } from "./fast-voice-tool-specs.js";
import { type FastVoiceToolCall, type FastVoiceToolDeps, runFastVoiceTool } from "./fast-voice-tools.js";

/**
 * Fast voice's two tools (Frank, 2026-11-15): only a live Fast voice call on
 * its exact attempt may run one, and whatever goes wrong inside a tool comes
 * back as words the voice can say, never as a failure that leaves the call
 * waiting.
 */

const liveCall = {
  agentId: "ada",
  callId: "call-1",
  instanceId: "attempt-1",
  sessionKey: "agent:ada:voice:call-1",
  realtimeMode: true,
  realtimeProvider: "openai",
  realtimeTools: [...FAST_VOICE_TOOLS],
};

function deps(overrides: Partial<FastVoiceToolDeps> = {}): FastVoiceToolDeps {
  return {
    getVoiceSession: vi.fn(() => liveCall) as unknown as FastVoiceToolDeps["getVoiceSession"],
    searchMemory: vi.fn(async () => ({ hits: [] })),
    askAgent: vi.fn(async () => ({ outcome: "answered" as const, output: "The agent answered." })),
    ...overrides,
  };
}

function toolCall(name: string, args: Record<string, unknown>): FastVoiceToolCall {
  return {
    sessionKey: liveCall.sessionKey,
    callId: liveCall.callId,
    instanceId: liveCall.instanceId,
    toolCallId: "tc-1",
    name,
    arguments: args,
  };
}

describe("Fast voice's tools", () => {
  it("are declared in no provider's format, each with its one required argument", () => {
    expect(FAST_VOICE_TOOLS.map((tool) => [tool.name, tool.parameters.required])).toEqual([
      ["look_up", ["query"]],
      ["ask_agent", ["request"]],
    ]);
    for (const tool of FAST_VOICE_TOOLS) {
      expect(tool).not.toHaveProperty("type");
      expect(tool.parameters.type).toBe("object");
    }
  });

  it("refuse a call that is not a live Fast voice call, as a transcript line is refused", async () => {
    const ordinaryCall = { ...liveCall, realtimeMode: false };
    for (const found of [undefined, ordinaryCall]) {
      const result = await runFastVoiceTool(
        toolCall("look_up", { query: "pricing" }),
        deps({ getVoiceSession: vi.fn(() => found) as unknown as FastVoiceToolDeps["getVoiceSession"] }),
      );
      expect(result).toMatchObject({ status: "refused", reason: "not_realtime_call" });
    }
  });

  it("refuse a call that leaves out its call or attempt, or names an attempt that is not the live one", async () => {
    const results = await Promise.all([
      runFastVoiceTool({ ...toolCall("look_up", { query: "x" }), callId: undefined }, deps()),
      runFastVoiceTool({ ...toolCall("look_up", { query: "x" }), instanceId: "" }, deps()),
      runFastVoiceTool({ ...toolCall("look_up", { query: "x" }), instanceId: "attempt-0" }, deps()),
    ]);
    expect(results.map((result) => result.status === "refused" && result.reason)).toEqual([
      "invalid_call",
      "invalid_call",
      "not_realtime_call",
    ]);
  });

  it("refuse a tool the call was not offered, as on a voice-bot that cannot run tools", async () => {
    const noTools = vi.fn(() => ({
      ...liveCall,
      realtimeTools: [],
    })) as unknown as FastVoiceToolDeps["getVoiceSession"];
    const result = await runFastVoiceTool(toolCall("ask_agent", { request: "x" }), deps({ getVoiceSession: noTools }));
    expect(result).toMatchObject({ status: "refused", reason: "invalid_call" });
  });

  it("look_up answers from the agent's memory, best match first, as the agent's own agent id", async () => {
    const searchMemory = vi.fn(async () => ({
      hits: [
        { space: "notes", file_path: "decisions/pricing.md", snippet: "Pricing: the Solo plan is 12 euros." },
        { space: "notes", file_path: "empty.md", snippet: "  " },
      ],
    }));
    const result = await runFastVoiceTool(
      toolCall("look_up", { query: "what did we decide on pricing" }),
      deps({ searchMemory }),
    );
    expect(searchMemory).toHaveBeenCalledWith("what did we decide on pricing", "ada");
    expect(result.status).toBe("ok");
    const output = (result as { output: string }).output;
    expect(output).toContain("1. decisions/pricing.md: Pricing: the Solo plan is 12 euros.");
    expect(output).not.toContain("empty.md");
  });

  it("look_up says when nothing matches, so the voice can offer the agent instead", async () => {
    const result = await runFastVoiceTool(toolCall("look_up", { query: "the moon" }), deps());
    expect(result).toEqual({
      status: "ok",
      output: "Nothing in the agent's memory matches that. Say so, and offer to ask the agent.",
    });
  });

  it("ask_agent hands the request, the live call and the tool call's id to the agent", async () => {
    const askAgent = vi.fn(async () => ({ outcome: "answered" as const, output: "It is booked." }));
    const result = await runFastVoiceTool(
      toolCall("ask_agent", { request: " Book the 3pm slot " }),
      deps({ askAgent }),
    );
    expect(askAgent).toHaveBeenCalledWith({ call: liveCall, toolCallId: "tc-1", request: "Book the 3pm slot" });
    expect(result).toEqual({ status: "ok", output: "It is booked." });
  });

  it("answers a missing argument, an unknown tool and a failure inside a tool with words the voice can say", async () => {
    const failing = deps({
      searchMemory: vi.fn(async () => {
        throw new Error("fold is down");
      }),
    });
    const cases = await Promise.all([
      runFastVoiceTool(toolCall("look_up", {}), deps()),
      runFastVoiceTool(toolCall("ask_agent", { request: 42 }), deps()),
      runFastVoiceTool(
        toolCall("open_door", {}),
        deps({
          getVoiceSession: vi.fn(() => ({
            ...liveCall,
            realtimeTools: [...liveCall.realtimeTools, { ...FAST_VOICE_TOOLS[0], name: "open_door" }],
          })) as unknown as FastVoiceToolDeps["getVoiceSession"],
        }),
      ),
      runFastVoiceTool(toolCall("look_up", { query: "x" }), failing),
    ]);
    for (const result of cases) {
      expect(result.status).toBe("ok");
      expect((result as { output: string }).output.length).toBeGreaterThan(0);
    }
    expect((cases[3] as { output: string }).output).not.toContain("fold is down");
  });
});
