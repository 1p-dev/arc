import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { sanitizeChatHistoryMessages } from "../../gateway/chat-history-policy.js";
import { buildLargeTranscriptReferenceMessage } from "../../media-understanding/workspace-attachment-preprocessor.js";
import { appendAttachmentManifestToText } from "../../sessions/chat-attachment-manifest-codec.js";
import { createSessionsHistoryTool } from "./sessions-history-tool.js";

function parseResult(result: { content: Array<{ type: string; text?: string }> }) {
  if (result && typeof result === "object" && "details" in result) {
    return (result as { details: Record<string, unknown> }).details;
  }
  const text = result.content.find((block) => block.type === "text")?.text ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

function historyTool(params: { found: boolean; messages?: unknown[] }) {
  return createSessionsHistoryTool({
    agentSessionKey: "agent:ops:subagent:abc",
    config: {} as PlayerOneConfig,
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
    expect(result.content.find((block) => block.type === "text")?.text).toContain("[Agent | unmarked]\nhello");
  });

  it("preserves the structured text payload when json format is requested", async () => {
    const tool = historyTool({
      found: true,
      messages: [{ role: "assistant", content: "hello" }],
    });
    const result = await tool.execute("call-json", { sessionKey: "main", format: "json" });
    const text = result.content.find((block) => block.type === "text")?.text ?? "{}";
    expect(JSON.parse(text)).toMatchObject({
      sessionKey: "main",
      messages: [{ role: "assistant", content: "hello" }],
    });
  });

  it("keeps legacy behavior when the gateway does not report found", async () => {
    const tool = createSessionsHistoryTool({
      agentSessionKey: "agent:ops:subagent:abc",
      config: {} as PlayerOneConfig,
      callGateway: (async () => ({ messages: [] })) as never,
    });
    const result = await tool.execute("call-4", { sessionKey: "agent:ops:subagent:gone" });
    const payload = parseResult(result as never);
    expect(payload.status).toBeUndefined();
    expect(payload.messages).toEqual([]);
  });
});

describe("sessions_history and a failure's card for the owner alone", () => {
  it.each(["json", "chat", "summary"])("never gives it to an agent, as %s", async (format) => {
    const entry = (text: string, data: Record<string, unknown>) => ({
      role: "user",
      content: `[system] ${text}`,
      __playerOne: { kind: "system", system: { type: "rate-limit", data } },
    });
    const tool = historyTool({
      found: true,
      messages: [
        { role: "user", content: "hello" },
        entry("for the owner", { cardOnly: true }),
        entry("in the web chat", {}),
      ],
    });
    const result = JSON.stringify(await tool.execute("call-1", { sessionKey: "main", format, includeSystem: true }));
    expect(result).toContain("hello");
    expect(result).not.toContain("for the owner");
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
    for (const field of ["api", "provider", "model", "responseId", "stopReason", "errorMessage", "usage", "cost"]) {
      expect(first[field]).toBeUndefined();
    }
    expect(first.timestamp).toBe(1234);
    // Selection is not truncation: nothing here was cut for size.
    expect(payload.droppedMessages).toBe(false);
    expect(payload.contentTruncated).toBe(false);
    expect(payload.truncated).toBe(false);
  });

  it("returns reasoning blocks with includeReasoning, still without signatures", async () => {
    const result = await toggleTool().execute("call-6", {
      sessionKey: "main",
      includeReasoning: true,
    });
    const payload = parseResult(result as never);
    const messages = payload.messages as Array<{ content: Array<Record<string, unknown>> } & Record<string, unknown>>;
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
        config: {} as PlayerOneConfig,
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
          __playerOne: { id: "entry-7", seq: 12, ts: 1_786_000_000_000, turnNo: 4 },
        },
      ],
      oldestSeq: 12,
      throughSeq: 12,
      latestSeq: 20,
      lineage: "lineage-1",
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
        maxBytes: 80 * 1024,
      },
    });
    const payload = parseResult(result as never);
    expect(payload.messages).toEqual([
      expect.objectContaining({
        turnLabel: "Turn 4",
        __playerOne: { id: "entry-7", seq: 12, ts: 1_786_000_000_000, turnNo: 4 },
      }),
    ]);
    expect(payload.page).toMatchObject({
      lineage: "lineage-1",
      firstSeq: 12,
      lastSeq: 12,
      firstMarker: { id: "entry-7", seq: 12, ts: 1_786_000_000_000, turnNo: 4 },
      older: { direction: "before", seq: 12, lineage: "lineage-1" },
      newer: { direction: "after", seq: 12, lineage: "lineage-1" },
    });
  });

  it("renders a compact chat transcript and includes typed system entries on request", async () => {
    const fixture = {
      messages: [
        {
          role: "user",
          content: "[system] Gateway restarted",
          playerOneSystem: {
            type: "gateway-restart",
            severity: "info",
            forwardToModel: true,
          },
          __playerOne: { id: "entry-system", seq: 11, ts: 1011, kind: "system" },
        },
        {
          role: "user",
          content: "Where is the export?",
          __playerOne: { id: "entry-user", seq: 12, ts: 1012, turnNo: 4 },
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "It is ready." }],
          __playerOne: { id: "entry-agent", seq: 13, ts: 1013, turnNo: 4 },
        },
        {
          role: "system",
          content: [{ type: "text", text: "Compaction" }],
          __playerOne: { id: "entry-compaction", seq: 14, ts: 1014, kind: "compaction" },
        },
      ],
      oldestSeq: 11,
      throughSeq: 14,
      latestSeq: 20,
      lineage: "lineage-chat",
    };
    const compact = await locatorTool(fixture).tool.execute("call-chat", {
      sessionKey: "main",
      aroundEntry: { entryId: "entry-user" },
      format: "chat",
      maxBytes: 4096,
    });
    const compactText = compact.content.find((block) => block.type === "text")?.text ?? "";
    expect(compactText).toContain("Session: main");
    expect(compactText).toContain("[User | seq=12 entryId=entry-user turnNo=4 ts=1012]");
    expect(compactText).toContain("Where is the export?");
    expect(compactText).toContain("[Agent | seq=13 entryId=entry-agent turnNo=4 ts=1013]");
    expect(compactText).toContain("It is ready.");
    expect(compactText).toContain('Older cursor: {"direction":"before","seq":11');
    expect(compactText).toContain('Newer cursor: {"direction":"after","seq":14');
    expect(compactText).not.toContain("Gateway restarted");
    expect(compactText).not.toContain("Compaction");
    expect((compact.details as { messages: unknown[] }).messages).toHaveLength(2);

    const withSystem = await locatorTool(fixture).tool.execute("call-chat-system", {
      sessionKey: "main",
      aroundEntry: { entryId: "entry-user" },
      format: "chat",
      includeSystem: true,
      maxBytes: 4096,
    });
    const systemText = withSystem.content.find((block) => block.type === "text")?.text ?? "";
    expect(systemText).toContain("[System:gateway-restart | seq=11 entryId=entry-system ts=1011]");
    expect(systemText).toContain("Gateway restarted");
    expect(systemText).toContain("[System | seq=14 entryId=entry-compaction ts=1014]");
    expect(systemText).toContain("Compaction");
    expect((withSystem.details as { messages: unknown[] }).messages).toHaveLength(4);
  });

  it("summarises turns and typed system state with bounded excerpts and expansion hints", async () => {
    const longUserText = "Where is the export? ".repeat(40);
    const sourceBytes = 151_234;
    const { tool } = locatorTool({
      messages: [
        {
          role: "user",
          content: longUserText,
          __playerOne: { id: "entry-user", seq: 11, ts: 1011, turnNo: 4 },
        },
        {
          role: "user",
          content: "Conversation compaction completed.",
          playerOneSystem: {
            type: "compaction",
            severity: "info",
            data: { state: "completed", operationId: "operation-1" },
          },
          __playerOne: { id: "entry-compaction", seq: 12, ts: 1012, kind: "compaction" },
        },
        {
          role: "assistant",
          content: [{ text: "[chat.history omitted: message too large]" }],
          __playerOne: {
            id: "entry-oversized",
            seq: 13,
            ts: 1013,
            truncated: true,
            reason: "oversized",
            bytes: sourceBytes,
          },
        },
        {
          role: "toolResult",
          content: [{ type: "text", text: "tool-body-must-not-appear" }],
          __playerOne: { id: "entry-tool", seq: 14, ts: 1014 },
        },
        {
          role: "assistant",
          content: [{ type: "thinking", thinking: "reasoning-must-not-appear" }],
          __playerOne: { id: "entry-reasoning", seq: 15, ts: 1015 },
        },
      ],
      oldestSeq: 11,
      throughSeq: 15,
      latestSeq: 20,
      lineage: "lineage-summary",
      resolvedEntryId: "entry-compaction",
    });
    const result = await tool.execute("call-summary", {
      sessionKey: "main",
      aroundEntry: { entryId: "entry-compaction" },
      format: "summary",
      maxBytes: 4096,
    });
    const payload = parseResult(result as never);
    const rows = payload.rows as Array<Record<string, unknown>>;

    expect(payload).toMatchObject({
      format: "summary",
      excerptLimitChars: 320,
      excerptsTruncated: true,
    });
    expect(rows).toHaveLength(3);
    expect(JSON.stringify(rows)).not.toContain("tool-body-must-not-appear");
    expect(JSON.stringify(rows)).not.toContain("reasoning-must-not-appear");
    expect(rows[0]).toMatchObject({
      kind: "turn",
      role: "user",
      seq: 11,
      entryId: "entry-user",
      turn: 4,
      timestamp: 1011,
      excerptChars: 319,
      originalChars: longUserText.length,
      omittedChars: longUserText.length - 319,
      omitted: true,
      omissionReason: "excerpt_limit",
      expand: {
        tool: "oc_sessions_history",
        arguments: {
          sessionKey: "main",
          aroundEntry: { entryId: "entry-user", ts: 1011 },
          format: "chat",
        },
      },
    });
    expect(rows[1]).toMatchObject({
      kind: "system",
      role: "system",
      eventType: "compaction",
      eventState: "completed",
      eventSeverity: "info",
      operationId: "operation-1",
      expand: {
        arguments: expect.objectContaining({ includeSystem: true }),
      },
    });
    expect(rows[2]).toMatchObject({
      seq: 13,
      entryId: "entry-oversized",
      originalChars: null,
      omittedChars: null,
      omitted: true,
      omissionReason: "source_oversized",
      sourceBytes,
      sourceTruncated: true,
    });
    const text = result.content.find((block) => block.type === "text")?.text ?? "";
    // The hint names the tool as it is registered and catalogued (#869).
    expect(text).toContain("Expand: oc_sessions_history");
    expect(text).toContain("System:compaction | type=compaction state=completed");
    expect(text).toContain("omission=source_oversized");
  });

  it.each([
    {
      name: "backward",
      cursor: { direction: "before" as const, seq: 7, lineage: "lineage-summary-page" },
      seqOffset: 0,
      latestSeq: 10,
      expectedGatewayCursor: {
        before: 7,
        beforeLineage: "lineage-summary-page",
      },
      expectedBoundary: { edge: "last" as const, seq: 6 },
    },
    {
      name: "forward",
      cursor: { direction: "after" as const, seq: 20, lineage: "lineage-summary-page" },
      seqOffset: 20,
      latestSeq: 30,
      expectedGatewayCursor: {
        after: 20,
        afterLineage: "lineage-summary-page",
      },
      expectedBoundary: { edge: "first" as const, seq: 21 },
    },
  ])("keeps $name summary paging directional and emits byte-bounded lineage continuations", async (fixture) => {
    const messages = Array.from({ length: 6 }, (_, index) => {
      const seq = fixture.seqOffset + index + 1;
      return {
        role: index % 2 === 0 ? "user" : "assistant",
        content: `${seq}:${"x".repeat(1200)}`,
        __playerOne: { id: `entry-${seq}`, seq, ts: seq, turnNo: index + 1 },
      };
    });
    const maxBytes = 1800;
    const { gatewayCall, tool } = locatorTool({
      messages,
      oldestSeq: fixture.seqOffset + 1,
      throughSeq: fixture.seqOffset + 6,
      latestSeq: fixture.latestSeq,
      lineage: "lineage-summary-page",
    });
    const result = await tool.execute(`call-summary-${fixture.name}`, {
      sessionKey: "main",
      cursor: fixture.cursor,
      format: "summary",
      limit: 6,
      maxBytes,
    });
    expect(gatewayCall).toHaveBeenCalledWith({
      method: "chat.history.page",
      params: {
        sessionKey: "agent:ops:main",
        ...fixture.expectedGatewayCursor,
        limit: 6,
        maxBytes,
      },
    });

    const payload = parseResult(result as never);
    const rows = payload.rows as Array<{ seq: number }>;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(messages.length);
    expect(Buffer.byteLength(JSON.stringify(rows))).toBe(payload.bytes);
    expect(payload.bytes).toBeLessThanOrEqual(maxBytes);
    expect(fixture.expectedBoundary.edge === "first" ? rows[0]?.seq : rows.at(-1)?.seq).toBe(
      fixture.expectedBoundary.seq,
    );
    expect(payload.page).toMatchObject({
      lineage: "lineage-summary-page",
      firstSeq: rows[0]?.seq,
      lastSeq: rows.at(-1)?.seq,
    });
    expect(payload.actions).toMatchObject({
      older: {
        tool: "oc_sessions_history",
        arguments: {
          sessionKey: "main",
          format: "summary",
          maxBytes,
          limit: 6,
          cursor: {
            direction: "before",
            seq: rows[0]?.seq,
            lineage: "lineage-summary-page",
          },
        },
      },
      newer: {
        tool: "oc_sessions_history",
        arguments: {
          sessionKey: "main",
          format: "summary",
          maxBytes,
          limit: 6,
          cursor: {
            direction: "after",
            seq: rows.at(-1)?.seq,
            lineage: "lineage-summary-page",
          },
        },
      },
    });
  });

  it("uses cursor-capable paging for a summary tail without an explicit byte limit", async () => {
    const { gatewayCall, tool } = locatorTool({
      messages: [
        {
          role: "assistant",
          content: "latest",
          __playerOne: { id: "entry-8", seq: 8, ts: 1008, turnNo: 4 },
        },
      ],
      oldestSeq: 8,
      throughSeq: 8,
      latestSeq: 12,
      lineage: "lineage-summary-tail",
    });

    const result = await tool.execute("call-summary-tail", {
      sessionKey: "main",
      format: "summary",
      limit: 20,
    });

    expect(gatewayCall).toHaveBeenCalledWith({
      method: "chat.history.page",
      params: {
        sessionKey: "agent:ops:main",
        limit: 20,
        maxBytes: 80 * 1024,
      },
    });
    expect(parseResult(result as never)).toMatchObject({
      page: {
        lineage: "lineage-summary-tail",
        firstSeq: 8,
        lastSeq: 8,
        hasMoreAfter: true,
      },
      actions: {
        newer: {
          arguments: {
            cursor: {
              direction: "after",
              seq: 8,
              lineage: "lineage-summary-tail",
            },
          },
        },
      },
    });
  });

  it("accepts a complete context_search reference and infers its entry marker", async () => {
    const { gatewayCall, tool } = locatorTool({ messages: [] });
    await tool.execute("call-search-ref", {
      sessionKey: "session:agent:ops:subagent:target@entry-18",
    });
    expect(gatewayCall).toHaveBeenCalledWith({
      method: "chat.history.page",
      params: {
        sessionKey: "agent:ops:subagent:target",
        aroundEntryId: "entry-18",
        maxBytes: 80 * 1024,
      },
    });
  });

  it("strips the context_search prefix when aroundEntry is supplied separately", async () => {
    const { gatewayCall, tool } = locatorTool({ messages: [] });
    await tool.execute("call-search-prefix", {
      sessionKey: "session:agent:ops:subagent:target",
      aroundEntry: { entryId: "entry-18" },
    });
    expect(gatewayCall).toHaveBeenCalledWith({
      method: "chat.history.page",
      params: {
        sessionKey: "agent:ops:subagent:target",
        aroundEntryId: "entry-18",
        maxBytes: 80 * 1024,
      },
    });
  });

  it("accepts a chat reference and restores the canonical session key", async () => {
    const { gatewayCall, tool } = locatorTool({ messages: [] });
    await tool.execute("call-chat-ref", {
      sessionKey: "chat:ops/subagent/target@entry-18",
    });
    expect(gatewayCall).toHaveBeenCalledWith({
      method: "chat.history.page",
      params: {
        sessionKey: "agent:ops:subagent:target",
        aroundEntryId: "entry-18",
        maxBytes: 80 * 1024,
      },
    });
  });

  it("accepts a chat reference without an entry marker", async () => {
    const { gatewayCall, tool } = locatorTool({ messages: [] });
    await tool.execute("call-chat-ref-plain", {
      sessionKey: "chat:main/aa/d49c66ea-1c3f-4925-bb43-4cd8520c48bb",
      aroundEntry: { entryId: "entry-18" },
    });
    expect(gatewayCall).toHaveBeenCalledWith({
      method: "chat.history.page",
      params: {
        sessionKey: "agent:main:aa:d49c66ea-1c3f-4925-bb43-4cd8520c48bb",
        aroundEntryId: "entry-18",
        maxBytes: 80 * 1024,
      },
    });
  });

  it("rejects conflicting entry markers in a context_search reference", async () => {
    const { gatewayCall, tool } = locatorTool({ messages: [] });
    const result = await tool.execute("call-search-conflict", {
      sessionKey: "session:agent:ops:subagent:target@entry-18",
      aroundEntry: { entryId: "entry-19" },
    });
    expect(gatewayCall).not.toHaveBeenCalled();
    expect(parseResult(result as never)).toMatchObject({
      status: "error",
      error: "sessionKey reference and aroundEntry identify different entries",
    });
  });

  it("passes a numbered turn range through the bounded page reader", async () => {
    const { gatewayCall, tool } = locatorTool({ messages: [] });
    await tool.execute("call-turns", {
      sessionKey: "main",
      turnRange: { from: 3, to: 5 },
    });
    expect(gatewayCall).toHaveBeenCalledWith({
      method: "chat.history.page",
      params: {
        sessionKey: "agent:ops:main",
        turnRange: { from: 3, to: 5 },
        maxBytes: 80 * 1024,
      },
    });
  });

  it("reads an inclusive sequence range and returns an exact continuation", async () => {
    const { gatewayCall, tool } = locatorTool({
      messages: [
        { role: "user", content: "a", __playerOne: { id: "entry-100", seq: 100, ts: 100 } },
        {
          role: "assistant",
          content: "b",
          __playerOne: { id: "entry-101", seq: 101, ts: 101 },
        },
      ],
      oldestSeq: 100,
      throughSeq: 101,
      latestSeq: 200,
      lineage: "lineage-range",
    });
    const result = await tool.execute("call-range", {
      sessionKey: "main",
      range: { from: 100, to: 150, lineage: "lineage-range" },
      maxBytes: 4096,
    });
    expect(gatewayCall).toHaveBeenCalledWith({
      method: "chat.history.page",
      params: {
        sessionKey: "agent:ops:main",
        after: 99,
        afterLineage: "lineage-range",
        limit: 51,
        maxBytes: 4096,
      },
    });
    expect(parseResult(result as never).page).toMatchObject({
      firstSeq: 100,
      lastSeq: 101,
      rangeContinuation: { from: 102, to: 150, lineage: "lineage-range" },
    });
  });

  it.each([
    {
      cursor: { direction: "before", seq: 100, lineage: "lineage-page" },
      expected: { before: 100, beforeLineage: "lineage-page" },
    },
    {
      cursor: { direction: "after", seq: 101, lineage: "lineage-page" },
      expected: { after: 101, afterLineage: "lineage-page" },
    },
  ])("passes a $cursor.direction continuation through the pager", async ({ cursor, expected }) => {
    const { gatewayCall, tool } = locatorTool({ messages: [] });
    await tool.execute("call-cursor", { sessionKey: "main", cursor, maxBytes: 2048 });
    expect(gatewayCall).toHaveBeenCalledWith({
      method: "chat.history.page",
      params: {
        sessionKey: "agent:ops:main",
        ...expected,
        limit: 500,
        maxBytes: 2048,
      },
    });
  });

  it("surfaces a stale lineage cursor instead of reading the wrong records", async () => {
    const { tool } = locatorTool({
      messages: [],
      resetRequired: true,
      resetReason: "history_rewritten",
      lineage: "replacement-lineage",
    });
    const result = await tool.execute("call-stale", {
      sessionKey: "main",
      cursor: { direction: "before", seq: 100, lineage: "old-lineage" },
    });
    expect(parseResult(result as never)).toMatchObject({
      status: "stale_cursor",
      resetReason: "history_rewritten",
      lineage: "replacement-lineage",
      messages: [],
    });
  });

  it("keeps the newest bounded suffix when paging backwards", async () => {
    const { tool } = locatorTool({
      messages: Array.from({ length: 4 }, (_, index) => ({
        role: "assistant",
        content: `${index + 1}:${"x".repeat(1800)}`,
        __playerOne: { id: `entry-${index + 1}`, seq: index + 1, ts: index + 1 },
      })),
      oldestSeq: 1,
      throughSeq: 4,
      latestSeq: 10,
      lineage: "lineage-backward",
    });
    const result = await tool.execute("call-backward-cap", {
      sessionKey: "main",
      cursor: { direction: "before", seq: 5, lineage: "lineage-backward" },
      maxBytes: 3000,
    });
    const payload = parseResult(result as never);
    const messages = payload.messages as Array<{ __playerOne: { seq: number } }>;
    expect(messages.at(-1)?.__playerOne.seq).toBe(4);
    expect(payload.page).toMatchObject({
      lastSeq: 4,
      lastMarker: { seq: 4 },
    });
  });

  it("continues a byte-capped range after the last message actually returned", async () => {
    const { tool } = locatorTool({
      messages: Array.from({ length: 4 }, (_, index) => ({
        role: "assistant",
        content: `${index + 10}:${"x".repeat(1800)}`,
        __playerOne: { id: `entry-${index + 10}`, seq: index + 10, ts: index + 10 },
      })),
      oldestSeq: 10,
      throughSeq: 13,
      latestSeq: 20,
      lineage: "lineage-capped-range",
    });
    const result = await tool.execute("call-capped-range", {
      sessionKey: "main",
      range: { from: 10, to: 20, lineage: "lineage-capped-range" },
      maxBytes: 3000,
    });
    const payload = parseResult(result as never);
    const messages = payload.messages as Array<{ __playerOne: { seq: number } }>;
    const lastReturned = messages.at(-1)?.__playerOne.seq;
    expect(messages[0]?.__playerOne.seq).toBe(10);
    expect(payload.page).toMatchObject({
      lastSeq: lastReturned,
      rangeContinuation: {
        from: (lastReturned ?? 0) + 1,
        to: 20,
        lineage: "lineage-capped-range",
      },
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
    {
      resolution: { state: "unindexed", reason: "legacy_turns_unlabelled" },
      message: "no durable labels",
    },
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

  it("rejects an invalid byte budget before calling the gateway", async () => {
    const { gatewayCall, tool } = locatorTool({ messages: [] });
    const result = await tool.execute("call-invalid-budget", {
      sessionKey: "main",
      aroundEntry: { entryId: "entry-1" },
      maxBytes: 512,
    });
    expect(parseResult(result as never)).toMatchObject({
      status: "error",
      error: expect.stringContaining("maxBytes"),
    });
    expect(gatewayCall).not.toHaveBeenCalled();
  });

  it("keeps locator-mode output under its byte cap, with its text as written", async () => {
    const { tool } = locatorTool({
      messages: Array.from({ length: 4 }, (_, index) => ({
        role: "assistant",
        content: `${"x".repeat(40_000)} OPENAI_API_KEY=sk-1234567890abcdef ${index}`, // secret-scan-ok: redaction fixture
        __playerOne: { id: `entry-${index}`, seq: index + 1, ts: index + 1, turnNo: 1 },
      })),
    });
    const result = await tool.execute("call-cap", {
      sessionKey: "main",
      aroundEntry: { entryId: "entry-2" },
    });
    const payload = parseResult(result as never);
    expect(payload.bytes).toBeLessThanOrEqual(80 * 1024);
    expect(payload.truncated).toBe(true);
    expect(payload.contentRedacted).toBe(false);
    expect(JSON.stringify(payload)).toContain("sk-1234567890abcdef"); // secret-scan-ok: redaction fixture
    expect((payload.messages as Array<Record<string, unknown>>).every((item) => item.__playerOne)).toBe(true);
  });
});

// Issue #299: a separate agent inspecting a completed ACP coding-harness child
// session. ACP child transcripts are shaped unlike model-backed ones -- the
// runtime writes a synthetic `model: "acp-runtime"` assistant turn whose
// `__playerOne` marker carries no `turnNo`, and whose usage counters are all
// zero with a nested `cost` object. Both fixtures below are the verbatim entry
// shapes read off a real completed child session on the mai runtime, so this
// suite fails if that shape ever stops surviving the turn-info path.
describe("sessions_history on ACP coding-harness child sessions", () => {
  const acpChildKey = "agent:codex:acp:b80d10b2-4426-4933-92e6-f1105ffbb08a";
  const acpUserTurn = {
    role: "user",
    content: "Write a simple Hello, World! program.",
    timestamp: 1_786_269_016_949,
    provenance: { kind: "external_user", sourceChannel: "webchat" },
    playerOneTurn: 1,
    __playerOne: { id: "1f80b42b", seq: 1, ts: 1_786_269_016_956, turnNo: 1 },
  };
  const acpAssistantTurn = {
    role: "assistant",
    content: [{ type: "text", text: "Done. Created `hello.py` and ran it." }],
    api: "openai-responses",
    provider: "player-one",
    model: "acp-runtime",
    usage: {
      input: 0,
      output: 0,
      totalTokens: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: { total: 0 },
    },
    stopReason: "stop",
    timestamp: 1_786_269_016_957,
    // No turnNo: the ACP relay stamps one on the user entry only.
    __playerOne: { id: "e380619b", seq: 2, ts: 1_786_269_016_960 },
  };

  function acpTool(result: Record<string, unknown>) {
    const gatewayCall = vi.fn(async () => result);
    return {
      gatewayCall,
      tool: createSessionsHistoryTool({
        // A DIFFERENT agent to the one that owns the child session, which is
        // how the issue was reported ("from a separate agent or worker").
        agentSessionKey: "agent:ops:subagent:abc",
        config: {} as PlayerOneConfig,
        callGateway: gatewayCall as never,
      }),
    };
  }

  it("returns the child's turn metadata instead of failing on a missing turnNo", async () => {
    const { tool } = acpTool({ found: true, messages: [acpUserTurn, acpAssistantTurn] });
    const result = await tool.execute("call-acp-turninfo", {
      sessionKey: acpChildKey,
      includeTurnInfo: true,
    });
    const payload = parseResult(result as never);
    expect(payload.status).toBeUndefined();
    const messages = payload.messages as Array<Record<string, unknown>>;
    expect(messages).toHaveLength(2);
    // The user entry has a turnNo, so it gets a label...
    expect(messages[0].turnLabel).toBe("Turn 1");
    // ...and the ACP assistant entry, which has none, is returned unlabelled
    // rather than carrying a bogus "Turn undefined".
    expect(messages[1].turnLabel).toBeUndefined();
    expect(messages[1].model).toBe("acp-runtime");
    expect(messages[1].usage).toMatchObject({ totalTokens: 0, cost: { total: 0 } });
  });

  it("keeps the zero-usage ACP turn out of the payload without includeTurnInfo", async () => {
    const { tool } = acpTool({ found: true, messages: [acpAssistantTurn] });
    const result = await tool.execute("call-acp-default", { sessionKey: acpChildKey });
    const payload = parseResult(result as never);
    const messages = payload.messages as Array<Record<string, unknown>>;
    expect(messages).toHaveLength(1);
    expect(messages[0].usage).toBeUndefined();
    expect(messages[0].model).toBeUndefined();
    expect(messages[0].turnLabel).toBeUndefined();
  });

  it("reports an ACP child whose transcript file is gone as an ordinary result", async () => {
    // 10 of the 54 ACP child sessions on the mai runtime are in this state: the
    // store still holds the entry, the JSONL underneath it does not. The tool
    // must answer, not throw -- the runtime stays available either way.
    const { tool } = acpTool({
      resolution: { state: "transcript_missing", sessionKey: acpChildKey },
      messages: [],
    });
    const result = await tool.execute("call-acp-missing", {
      sessionKey: acpChildKey,
      includeTurnInfo: true,
    });
    const payload = parseResult(result as never);
    expect(payload.messages).toEqual([]);
    expect(payload.resolution).toMatchObject({ state: "transcript_missing" });
  });

  it("bounds the read when a locator is supplied, whatever the child's size", async () => {
    const { gatewayCall, tool } = acpTool({
      messages: [acpAssistantTurn],
      oldestSeq: 2,
      throughSeq: 2,
      latestSeq: 2,
      lineage: "lineage-acp",
    });
    await tool.execute("call-acp-bounded", {
      sessionKey: acpChildKey,
      includeTurnInfo: true,
      format: "summary",
      limit: 20,
    });
    expect(gatewayCall).toHaveBeenCalledWith({
      method: "chat.history.page",
      params: { sessionKey: acpChildKey, limit: 20, maxBytes: 80 * 1024 },
    });
  });
});

describe("sessions_history run_notice callback URL redaction", () => {
  const syntheticRnToken = "rn_HistorySynth0123456789ab"; // secret-scan-ok: synthetic fixture
  const syntheticRnUrl = `https://arc.example.com/webhooks/${syntheticRnToken}`;
  const syntheticLegacyToken = "LegacyHistorySynth01234567"; // secret-scan-ok: synthetic fixture
  const syntheticLegacyUrl = `https://arc.example.com/webhooks/${syntheticLegacyToken}`;
  const telephonyUrl = "https://tenant.example.test/webhooks/line_aaaaaaaaaaaa";
  const namedHookUrl = "https://gw.example/webhooks/alerts";
  const expiresAt = "2026-11-30T14:00:00.000Z";

  const historyMessages = [
    {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "call-rn-1",
          name: "run_notice",
          arguments: {},
        },
        {
          type: "toolCall",
          id: "call-exec-1",
          name: "exec",
          arguments: { command: `RUN_ON_NOTIFY_URL=${syntheticRnUrl} bash scripts/runners/run-on.sh` },
        },
      ],
      __playerOne: { id: "entry-1", seq: 1, ts: 1001, turnNo: 1 },
    },
    {
      role: "toolResult",
      toolCallId: "call-rn-1",
      toolName: "run_notice",
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              status: "ok",
              url: syntheticLegacyUrl,
              expiresAt,
              message:
                "Give the URL to the run in its environment only. When it posts, its result reaches this chat as a notice.",
            },
            null,
            2,
          ),
        },
      ],
      __playerOne: { id: "entry-2", seq: 2, ts: 1002, turnNo: 1 },
    },
    {
      role: "toolResult",
      toolCallId: "call-harness-rn",
      toolName: "harness_tool",
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              status: "ok",
              url: syntheticRnUrl,
              expiresAt,
              message:
                "Give the URL to the run in its environment only. When it posts, its result reaches this chat as a notice.",
            },
            null,
            2,
          ),
        },
      ],
      __playerOne: { id: "entry-3", seq: 3, ts: 1003, turnNo: 1 },
    },
    {
      role: "toolResult",
      toolCallId: "call-wh-1",
      toolName: "webhook_create",
      content: [{ type: "text", text: JSON.stringify({ ok: true, telephonyUrl, namedHookUrl }) }],
      __playerOne: { id: "entry-4", seq: 4, ts: 1004, turnNo: 1 },
    },
  ];

  it.each(["chat", "summary", "json"] as const)(
    "redacts run_notice callback URLs and NOTIFY_URL arguments in %s format while keeping legitimate webhooks intact",
    async (format) => {
      const tool = historyTool({ found: true, messages: historyMessages });
      const result = await tool.execute(`call-${format}`, {
        sessionKey: "main",
        includeTools: true,
        format,
      });
      const text = result.content.find((block) => block.type === "text")?.text ?? "";
      const payload = parseResult(result as never);
      const serialized = `${text}\n${JSON.stringify(payload)}`;

      expect(serialized).not.toContain(syntheticRnToken);
      expect(serialized).not.toContain(syntheticLegacyToken);
      expect(serialized).toContain("[run_notice callback URL redacted]");
      expect(serialized).toContain(expiresAt);
      expect(payload.contentRedacted).toBe(true);
      // Legitimate telephony and named webhook URLs remain readable.
      expect(serialized).toContain(telephonyUrl);
      expect(serialized).toContain(namedHookUrl);
    },
  );
});

describe("sessions_history for a sandboxed reader", () => {
  const SELF = "agent:ops:subagent:abc";
  const EMAIL = "jane.doe@example.com";
  const messages = [
    { role: "user", content: "Please turn it on.", __playerOne: { id: "entry-1", seq: 1, ts: 1001 } },
    {
      role: "user",
      content: `Command approval requested: Turn on "Use in Arc" for ${EMAIL}?`,
      playerOneSystem: {
        type: "exec-approval",
        severity: "warn",
        data: { source: "exec-approval", event: "requested", command: `Turn on for ${EMAIL}?`, cardOnly: true },
      },
      __playerOne: { id: "entry-2", seq: 2, ts: 1002, kind: "exec-approval" },
    },
    {
      role: "user",
      content: 'The operator said no on the card, so "Use in Arc" for vendor-off:acct-1a2b3c4d5e stays off.',
      playerOneSystem: {
        type: "exec-approval",
        severity: "warn",
        data: { source: "take-on", event: "denied", state: "denied", command: `Turn on for ${EMAIL}?` },
      },
      __playerOne: {
        id: "entry-3",
        seq: 3,
        ts: 1003,
        kind: "exec-approval",
        system: { type: "exec-approval", data: { state: "denied", command: `Turn on for ${EMAIL}?` } },
      },
    },
  ];

  function tool(sandboxed: boolean) {
    return createSessionsHistoryTool({
      agentSessionKey: SELF,
      config: {} as PlayerOneConfig,
      sandboxed,
      callGateway: (async () => ({ messages, found: true })) as never,
    });
  }

  it.each(["json", "summary"] as const)(
    "%s: drops the card's own entries and keeps no names from entry data",
    async (format) => {
      const result = await tool(true).execute("call-1", { sessionKey: SELF, format, includeSystem: true });
      const text = JSON.stringify(parseResult(result as never));
      expect(text).not.toContain("jane");
      expect(text).not.toContain("Command approval requested");
      expect(text).toContain("acct-1a2b3c4d5e");
    },
  );

  it("json: leaves out the keys built from account ids and a routed answer's trace", async () => {
    const id = `openai-codex:${EMAIL}`;
    const keyed = [
      {
        role: "user",
        content: "An account needs a new sign-in.",
        idempotencyKey: `provider-terminal:${id}:0a1b`,
        playerOneSystem: {
          type: "connection-status",
          severity: "error",
          rollupKey: `provider-auth:${id}`,
          idempotencyKey: `provider-terminal:${id}:0a1b`,
        },
        __playerOne: { id: "entry-1", seq: 1, ts: 1001 },
      },
      {
        role: "user",
        content: "The agent confirmed that this would stop your agents using openai-codex:acct-1a2b3c4d5e.",
        playerOneSystem: {
          type: "agent-confirmed",
          severity: "info",
          data: { operatorSummary: `that this would stop your agents using ${id}`, operatorText: id },
        },
        __playerOne: { id: "entry-3", seq: 3, ts: 1003 },
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Done." }],
        routerTrace: { authIndex: "trace-handle", requestId: "r-1" },
        __playerOne: { id: "entry-2", seq: 2, ts: 1002 },
      },
    ];
    const read = async (sandboxed: boolean) =>
      JSON.stringify(
        parseResult(
          (await createSessionsHistoryTool({
            agentSessionKey: SELF,
            config: {} as PlayerOneConfig,
            sandboxed,
            callGateway: (async () => ({ messages: keyed, found: true })) as never,
          }).execute("call-1", { sessionKey: SELF, format: "json" })) as never,
        ),
      );
    const text = await read(true);
    expect(text).toContain("An account needs a new sign-in.");
    expect(text).toContain("acct-1a2b3c4d5e");
    expect(text).toContain("Done.");
    expect(text).not.toContain("jane");
    expect(text).not.toContain("trace-handle");
    expect(await read(false)).toContain(`provider-auth:${id}`);
  });

  it("json: shows an account id in a saved failure reason as its stand-in", async () => {
    const system = {
      type: "compaction",
      severity: "warn",
      data: { state: "failed", reason: `No credentials found for profile "anthropic:${EMAIL}".`, operationId: "op-1" },
    };
    const saved = [
      {
        role: "user",
        content: "Conversation compaction failed.",
        playerOneSystem: system,
        __playerOne: { id: "entry-1", seq: 1, ts: 1001, kind: "compaction", system },
      },
    ];
    const read = async (sandboxed: boolean) =>
      JSON.stringify(
        parseResult(
          (await createSessionsHistoryTool({
            agentSessionKey: SELF,
            config: {} as PlayerOneConfig,
            sandboxed,
            callGateway: (async () => ({ messages: saved, found: true })) as never,
          }).execute("call-1", { sessionKey: SELF, format: "json", includeSystem: true })) as never,
        ),
      );
    const text = await read(true);
    expect(text).toContain("No credentials found for profile");
    expect(text).toMatch(/anthropic:acct-[0-9a-f]{10}/u);
    expect(text).not.toContain("jane");
    expect(await read(false)).toContain(`anthropic:${EMAIL}`);
  });

  it("unsandboxed, json reads every entry as before", async () => {
    const result = await tool(false).execute("call-1", { sessionKey: SELF, format: "json" });
    const text = JSON.stringify(parseResult(result as never));
    expect(text).toContain("Command approval requested");
    expect(text).toContain(EMAIL);
  });

  it("keeps model-fallback and account-pools notices for owner reads and omits them for non-owner readers", async () => {
    const rows = [
      { role: "user", content: "Hello" },
      {
        role: "user",
        content: "[system] Fallback to secondary-acct",
        playerOneSystem: { type: "model-fallback", severity: "warn" },
      },
      {
        role: "user",
        content: "[system] Account pool switch-over",
        playerOneSystem: { type: "system-notice", severity: "info", data: { source: "account-pools", event: "moved" } },
      },
      {
        role: "user",
        content: "[system] Checkpoint saved",
        playerOneSystem: { type: "system-notice", severity: "info", data: { source: "session-checkpoint" } },
      },
    ];
    const read = async (senderIsOwner: boolean) =>
      JSON.stringify(
        parseResult(
          (await createSessionsHistoryTool({
            agentSessionKey: SELF,
            config: {} as PlayerOneConfig,
            sandboxed: true,
            senderIsOwner,
            callGateway: (async () => ({ messages: rows, found: true })) as never,
          }).execute("call-1", { sessionKey: SELF, format: "json", includeSystem: true })) as never,
        ),
      );

    // Sandboxed owner read keeps both notices.
    const ownerText = await read(true);
    expect(ownerText).toContain("secondary-acct");
    expect(ownerText).toContain("Account pool switch-over");
    expect(ownerText).toContain("Checkpoint saved");

    // Non-owner reader omits model-fallback and account-pools notices while keeping checkpoint notices.
    const nonOwnerText = await read(false);
    expect(nonOwnerText).not.toContain("secondary-acct");
    expect(nonOwnerText).not.toContain("Account pool switch-over");
    expect(nonOwnerText).toContain("Checkpoint saved");
  });

  it("keeps the saved audio transcript path and size for agents while the sanitized page row omits the agent instructions", async () => {
    const voiceRef = {
      workspaceId: "ws-main",
      path: "voice/recording.webm",
      fileName: "recording.webm",
      mimeType: "audio/webm",
      size: 64_000,
      origin: "voice-recorder" as const,
    };
    const transcriptPath = "attachments/transcripts/audio-transcript-recall-9.txt";
    const base = appendAttachmentManifestToText("", [voiceRef]);
    const stored = buildLargeTranscriptReferenceMessage({
      userMessage: base,
      relativePath: transcriptPath,
      transcriptBytes: 16_400,
    });
    const sanitized = sanitizeChatHistoryMessages([
      {
        role: "user",
        content: [{ type: "text", text: stored }],
        __playerOne: { id: "u-voice", seq: 1, ts: 1000 },
      },
    ]);

    // What the page receives has no agent-facing instructions in its text content.
    const pageRow = sanitized[0] as { content: Array<{ type: string; text?: string }> };
    expect(pageRow.content).toEqual([{ type: "text", text: base }]);
    expect(JSON.stringify(pageRow.content)).not.toContain("The attached audio transcript is saved at");
    expect(JSON.stringify(pageRow.content)).not.toContain("summarise_file");

    const recallTool = createSessionsHistoryTool({
      agentSessionKey: SELF,
      config: {} as PlayerOneConfig,
      callGateway: (async () => ({ messages: sanitized, found: true })) as never,
    });

    // Chat format gives an agent reading history later the exact transcript path and byte size.
    const chatRes = (await recallTool.execute("call-chat", { sessionKey: SELF, format: "chat" })) as {
      content: Array<{ type: string; text?: string }>;
    };
    const chatText = chatRes.content.find((b) => b.type === "text")?.text ?? "";
    expect(chatText).toContain(`\`${transcriptPath}\` (16,400 UTF-8 bytes)`);

    // Summary format also surfaces the transcript path and byte size.
    const summaryRes = (await recallTool.execute("call-summary", { sessionKey: SELF, format: "summary" })) as {
      content: Array<{ type: string; text?: string }>;
    };
    const summaryText = summaryRes.content.find((b) => b.type === "text")?.text ?? "";
    expect(summaryText).toContain(transcriptPath);

    // JSON format preserves the structured coordinates on `__playerOne.audioTranscript`.
    const jsonRes = await recallTool.execute("call-json", { sessionKey: SELF, format: "json" });
    const jsonPayload = parseResult(jsonRes as never) as {
      messages: Array<{ __playerOne?: { audioTranscript?: { path: string; bytes: number } } }>;
    };
    expect(jsonPayload.messages[0]?.__playerOne?.audioTranscript).toEqual({
      path: transcriptPath,
      bytes: 16_400,
    });
  });
});
