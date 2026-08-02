import { describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { createSessionsHistoryTool } from "./sessions-history-tool.js";

function parseResult(result: { content: Array<{ type: string; text?: string }> }) {
  const text = result.content.find((block) => block.type === "text")?.text ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

function historyTool(params: { found: boolean; messages?: unknown[] }) {
  return createSessionsHistoryTool({
    agentSessionKey: "agent:ops:subagent:abc",
    config: {} as OpenClawConfig,
    callGateway: (async () => ({
      messages: params.messages ?? [],
      found: params.found,
    })) as never,
  });
}

describe("sessions_history found flag", () => {
  it("treats the requester's never-materialized main as an empty transcript, not an error", async () => {
    const tool = historyTool({ found: false });
    const result = await tool.execute("call-1", { sessionKey: "main" });
    const payload = parseResult(result as never);
    expect(payload.status).toBeUndefined();
    expect(payload.sessionKey).toBe("main");
    expect(payload.messages).toEqual([]);
  });

  it("errors on found=false for a non-main key (typo'd or stale)", async () => {
    const tool = historyTool({ found: false });
    const result = await tool.execute("call-2", { sessionKey: "agent:ops:subagent:gone" });
    const payload = parseResult(result as never);
    expect(payload.status).toBe("error");
    expect(payload.error).toContain("Session not found: agent:ops:subagent:gone");
  });

  it("returns history normally when the session exists", async () => {
    const tool = historyTool({
      found: true,
      messages: [{ role: "assistant", content: "hello" }],
    });
    const result = await tool.execute("call-3", { sessionKey: "main" });
    const payload = parseResult(result as never);
    expect(payload.status).toBeUndefined();
    expect(payload.messages).toEqual([{ role: "assistant", content: "hello" }]);
  });

  it("keeps legacy behavior when the gateway does not report found", async () => {
    const tool = createSessionsHistoryTool({
      agentSessionKey: "agent:ops:subagent:abc",
      config: {} as OpenClawConfig,
      callGateway: (async () => ({ messages: [] })) as never,
    });
    const result = await tool.execute("call-4", { sessionKey: "agent:ops:subagent:gone" });
    const payload = parseResult(result as never);
    expect(payload.status).toBeUndefined();
    expect(payload.messages).toEqual([]);
  });
});

describe("sessions_history reasoning and turn info toggles", () => {
  const assistantTurn = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "chain of thought", thinkingSignature: "sig" },
      { type: "text", text: "answer" },
    ],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-opus-4-8",
    responseId: "resp-1",
    stopReason: "stop",
    errorMessage: "boom",
    usage: { input: 10, output: 20 },
    cost: { total: 0.01 },
    timestamp: 1234,
  };
  const reasoningOnlyTurn = {
    role: "assistant",
    content: [{ type: "thinking", thinking: "internal only", thinkingSignature: "sig2" }],
  };

  function toggleTool() {
    return historyTool({ found: true, messages: [assistantTurn, reasoningOnlyTurn] });
  }

  it("strips reasoning blocks and turn metadata by default", async () => {
    const result = await toggleTool().execute("call-5", { sessionKey: "main" });
    const payload = parseResult(result as never);
    const messages = payload.messages as Array<Record<string, unknown>>;
    // The reasoning-only message is dropped entirely, not returned as an empty shell.
    expect(messages).toHaveLength(1);
    const first = messages[0];
    expect(first.content).toEqual([{ type: "text", text: "answer" }]);
    for (const field of [
      "api",
      "provider",
      "model",
      "responseId",
      "stopReason",
      "errorMessage",
      "usage",
      "cost",
    ]) {
      expect(first[field]).toBeUndefined();
    }
    expect(first.timestamp).toBe(1234);
    // Selection is not truncation: nothing here was cut for size.
    expect(payload.droppedMessages).toBe(false);
  });

  it("returns reasoning blocks with includeReasoning, still without signatures", async () => {
    const result = await toggleTool().execute("call-6", {
      sessionKey: "main",
      includeReasoning: true,
    });
    const payload = parseResult(result as never);
    const messages = payload.messages as Array<
      { content: Array<Record<string, unknown>> } & Record<string, unknown>
    >;
    expect(messages).toHaveLength(2);
    const thinkingBlock = messages[0].content.find((block) => block.type === "thinking");
    expect(thinkingBlock?.thinking).toBe("chain of thought");
    expect(thinkingBlock?.thinkingSignature).toBeUndefined();
    expect(messages[1].content).toEqual([{ type: "thinking", thinking: "internal only" }]);
    // Turn metadata stays off unless independently requested.
    expect(messages[0].model).toBeUndefined();
    expect(messages[0].usage).toBeUndefined();
  });

  it("returns per-turn agent metadata with includeTurnInfo", async () => {
    const result = await toggleTool().execute("call-7", {
      sessionKey: "main",
      includeTurnInfo: true,
    });
    const payload = parseResult(result as never);
    const messages = payload.messages as Array<Record<string, unknown>>;
    expect(messages).toHaveLength(1);
    const first = messages[0];
    expect(first.model).toBe("claude-opus-4-8");
    expect(first.provider).toBe("anthropic");
    expect(first.stopReason).toBe("stop");
    expect(first.errorMessage).toBe("boom");
    expect(first.usage).toEqual({ input: 10, output: 20 });
    expect(first.cost).toEqual({ total: 0.01 });
    // Reasoning stays off unless independently requested.
    expect(first.content).toEqual([{ type: "text", text: "answer" }]);
  });
});

describe("sessions_history locator modes", () => {
  function locatorTool(result: Record<string, unknown>) {
    const gatewayCall = vi.fn(async () => result);
    return {
      gatewayCall,
      tool: createSessionsHistoryTool({
        agentSessionKey: "agent:ops:subagent:abc",
        config: {} as OpenClawConfig,
        callGateway: gatewayCall as never,
      }),
    };
  }

  it("reads a centred entry window and preserves locator metadata", async () => {
    const { gatewayCall, tool } = locatorTool({
      messages: [
        {
          role: "assistant",
          content: "answer",
          __openclaw: { id: "entry-7", seq: 12, ts: 1_786_000_000_000, turnNo: 4 },
        },
      ],
    });
    const result = await tool.execute("call-around", {
      sessionKey: "main",
      aroundEntry: { entryId: "entry-7", ts: 1_786_000_000_000 },
      includeTurnInfo: true,
      limit: 25,
    });
    expect(gatewayCall).toHaveBeenCalledWith({
      method: "chat.history.page",
      params: {
        sessionKey: "agent:ops:main",
        aroundEntryId: "entry-7",
        aroundTs: 1_786_000_000_000,
        limit: 25,
      },
    });
    expect(parseResult(result as never).messages).toEqual([
      expect.objectContaining({
        turnLabel: "Turn 4",
        __openclaw: { id: "entry-7", seq: 12, ts: 1_786_000_000_000, turnNo: 4 },
      }),
    ]);
  });

  it("passes a numbered turn range through the bounded page reader", async () => {
    const { gatewayCall, tool } = locatorTool({ messages: [] });
    await tool.execute("call-turns", {
      sessionKey: "main",
      turnRange: { from: 3, to: 5 },
    });
    expect(gatewayCall).toHaveBeenCalledWith({
      method: "chat.history.page",
      params: { sessionKey: "agent:ops:main", turnRange: { from: 3, to: 5 } },
    });
  });

  it.each([
    {
      resolution: {
        state: "summarised",
        compaction: { operationId: "operation-1", compactionEntryId: "compaction-entry-1" },
      },
      message: "summarised",
    },
    { resolution: { state: "gone", reason: "truncated" }, message: "truncated" },
    { resolution: { state: "unindexed", reason: "partial" }, message: "not indexed" },
  ])("surfaces a $resolution.state miss without falling back to the tail", async (fixture) => {
    const { gatewayCall, tool } = locatorTool({ messages: [], resolution: fixture.resolution });
    const result = await tool.execute("call-miss", {
      sessionKey: "main",
      aroundEntry: { entryId: "missing-entry" },
    });
    const payload = parseResult(result as never);
    expect(payload.resolution).toEqual(fixture.resolution);
    expect(payload.message).toContain(fixture.message);
    expect(payload.messages).toEqual([]);
    expect(gatewayCall).toHaveBeenCalledTimes(1);
  });

  it("rejects ambiguous locator modes before calling the gateway", async () => {
    const { gatewayCall, tool } = locatorTool({ messages: [] });
    const result = await tool.execute("call-ambiguous", {
      sessionKey: "main",
      aroundEntry: { entryId: "entry-1" },
      turnRange: { from: 1, to: 2 },
    });
    expect(parseResult(result as never)).toMatchObject({
      status: "error",
      error: expect.stringContaining("mutually exclusive"),
    });
    expect(gatewayCall).not.toHaveBeenCalled();
  });

  it("keeps locator-mode output under its byte cap and redacts credentials", async () => {
    const { tool } = locatorTool({
      messages: Array.from({ length: 4 }, (_, index) => ({
        role: "assistant",
        content: `${"x".repeat(40_000)} OPENAI_API_KEY=sk-1234567890abcdef ${index}`, // secret-scan-ok: redaction fixture
        __openclaw: { id: `entry-${index}`, seq: index + 1, ts: index + 1, turnNo: 1 },
      })),
    });
    const result = await tool.execute("call-cap", {
      sessionKey: "main",
      aroundEntry: { entryId: "entry-2" },
    });
    const payload = parseResult(result as never);
    expect(payload.bytes).toBeLessThanOrEqual(80 * 1024);
    expect(payload.truncated).toBe(true);
    expect(payload.contentRedacted).toBe(true);
    expect(JSON.stringify(payload)).not.toContain("sk-1234567890abcdef");
    expect(
      (payload.messages as Array<Record<string, unknown>>).every((item) => item.__openclaw),
    ).toBe(true);
  });
});
