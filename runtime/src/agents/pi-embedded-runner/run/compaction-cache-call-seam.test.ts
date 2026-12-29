import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import type { AgentCompactionConfig } from "../../../config/types.agent-defaults.js";
import type { CompactionCacheCallTransport } from "../../compaction-cache-call-transport.js";
import type { CacheCallAgent } from "../../compaction-cache-call.js";
import { OPENAI_WEBSOCKET_CACHE_CALL_TRANSPORT } from "../../openai-ws-stream.js";
import { setSystemUsageSink, type SystemUsageReport } from "../../usage-sink.js";
import {
  attemptEndedRefusedForSize,
  findEntryIdForMessage,
  runAttemptCompactionCacheCall,
} from "./compaction-cache-call-seam.js";

function reply(timestamp: number, extra: Record<string, unknown> = {}): AgentMessage {
  return {
    role: "assistant",
    provider: "fixture",
    model: "flagship",
    content: [],
    timestamp,
    ...extra,
  } as unknown as AgentMessage;
}

describe("attemptEndedRefusedForSize", () => {
  const refusal = "prompt is too long: 1002832 tokens > 1000000 maximum";
  const failedReply = (errorMessage: string) => ({ role: "assistant", stopReason: "error", errorMessage });

  it("reads a reply the provider refused as too long", () => {
    expect(attemptEndedRefusedForSize({ promptError: undefined, lastMessage: failedReply(refusal) })).toBe(true);
  });

  it("reads a prompt error that is a refusal for size", () => {
    expect(attemptEndedRefusedForSize({ promptError: new Error(refusal), lastMessage: undefined })).toBe(true);
  });

  it("reads a prompt error alone, as run.ts does, even when the last reply was refused", () => {
    expect(
      attemptEndedRefusedForSize({ promptError: new Error("socket hang up"), lastMessage: failedReply(refusal) }),
    ).toBe(false);
  });

  it("does not take another failure, a finished reply, or a failed compaction for a refusal", () => {
    expect(attemptEndedRefusedForSize({ promptError: undefined, lastMessage: failedReply("overloaded") })).toBe(false);
    expect(
      attemptEndedRefusedForSize({ promptError: undefined, lastMessage: { role: "assistant", stopReason: "stop" } }),
    ).toBe(false);
    expect(
      attemptEndedRefusedForSize({
        promptError: new Error("Context overflow: summarization failed: prompt is too long"),
        lastMessage: undefined,
      }),
    ).toBe(false);
  });
});

describe("findEntryIdForMessage", () => {
  it("finds the entry that holds the very message", () => {
    const message = reply(10);
    const entries = [
      { type: "message", id: "a", message: reply(10) },
      { type: "message", id: "b", message },
    ];
    expect(findEntryIdForMessage(entries, message)).toBe("b");
  });

  it("finds a reply the run loaded as a copy, by its model and timestamp", () => {
    const entries = [
      { type: "message", id: "a", message: reply(10) },
      { type: "message", id: "b", message: reply(20) },
      { type: "custom", id: "c", customType: "player-one.other" },
    ];
    expect(findEntryIdForMessage(entries, reply(20))).toBe("b");
  });

  it.each([
    { name: "no entry has the timestamp", entries: [{ type: "message", id: "a", message: reply(10) }] },
    {
      name: "two entries share it",
      entries: [
        { type: "message", id: "a", message: reply(20) },
        { type: "message", id: "b", message: reply(20) },
      ],
    },
    {
      name: "the timestamp belongs to another model's reply",
      entries: [{ type: "message", id: "a", message: reply(20, { model: "other" }) }],
    },
    { name: "the entry has no id", entries: [{ type: "message", message: reply(20) }] },
  ])("gives nothing when $name, so the cut is never tied to a guess", ({ entries }) => {
    expect(findEntryIdForMessage(entries, reply(20))).toBeUndefined();
  });

  it("does not match a user message by timestamp", () => {
    const user = { role: "user", content: "hi", timestamp: 20 } as AgentMessage;
    const entries = [{ type: "message", id: "a", message: { role: "user", content: "hi", timestamp: 20 } }];
    expect(findEntryIdForMessage(entries, user)).toBeUndefined();
  });
});

describe("runAttemptCompactionCacheCall", () => {
  const SUMMARY = "## Goal\n- finish the report";
  const now = Date.now();

  function measuredReply(promptTokens: number): AgentMessage {
    return {
      role: "assistant",
      provider: "anthropic",
      model: "fixture-flagship",
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: `call_${promptTokens}`, name: "read", arguments: {} }],
      usage: { input: promptTokens, cacheRead: 0, cacheWrite: 0, output: 5 }, // secret-scan-ok -- token count
      timestamp: now - 1_000,
    } as unknown as AgentMessage;
  }

  function setup(
    options: {
      api?: string;
      transport?: string;
      turnTransport?: CompactionCacheCallTransport;
      answer?: () => AssistantMessage;
      entries?: (messages: AgentMessage[]) => unknown[];
      sessionKey?: string;
      authProfileId?: string;
    } = {},
  ) {
    const messages = [
      { role: "user", content: "write the report", timestamp: now - 60_000 } as AgentMessage,
      measuredReply(50_000),
      {
        role: "toolResult",
        toolCallId: "call_50000",
        toolName: "read",
        content: [{ type: "text", text: "out" }],
      } as unknown as AgentMessage,
      measuredReply(70_000),
    ];
    const flag: boolean[] = [];
    let inFlightDuringCall: boolean | undefined;
    const streamFunction = vi.fn(() => {
      inFlightDuringCall = flag.at(-1);
      const answer =
        options.answer?.() ??
        ({
          role: "assistant",
          provider: "anthropic",
          model: "fixture-flagship",
          stopReason: "stop",
          content: [{ type: "text", text: SUMMARY }],
          usage: { input: 100, cacheRead: 69_000, cacheWrite: 0, output: 50 },
          timestamp: now,
        } as unknown as AssistantMessage);
      return { result: async () => answer };
    });
    const agent = {
      state: {
        systemPrompt: "SYSTEM",
        model: { provider: "anthropic", id: "fixture-flagship", api: options.api ?? "anthropic-messages" },
        thinkingLevel: "off",
        tools: [],
        messages,
      },
      convertToLlm: (input: AgentMessage[]) => input,
      streamFunction,
      transport: options.transport ?? "sse",
    } as unknown as CacheCallAgent;
    const entries =
      options.entries?.(messages) ?? messages.map((message, index) => ({ type: "message", id: `e-${index}`, message }));
    const call = (
      compaction?: AgentCompactionConfig,
      summarySize = { targetTokens: 10_000, replyRoomTokens: 20_000 }, // secret-scan-ok -- token count
    ) =>
      runAttemptCompactionCacheCall({
        agent,
        readBranch: () => entries,
        contextWindowTokens: 100_000, // secret-scan-ok -- token count
        cacheLifetime: "unknown",
        compaction,
        summarySize,
        reachableTool: (name) => name === "context_search",
        turnTransport: options.turnTransport,
        signal: new AbortController().signal,
        runId: "run-1",
        sessionKey: options.sessionKey,
        ...(options.authProfileId ? { authProfileId: options.authProfileId } : {}),
        setCallInFlight: (inFlight) => flag.push(inFlight),
      });
    return { call, flag, streamFunction, inFlightDuringCall: () => inFlightDuringCall };
  }

  it("returns the summary with the reach line, and the entry the kept part starts at", async () => {
    const { call } = setup();

    const checkpoint = await call();

    expect(checkpoint?.firstKeptEntryId).toBe("e-3");
    expect(checkpoint?.summary.startsWith(SUMMARY)).toBe(true);
    expect(checkpoint?.summary).toContain("`context_search`");
    expect(checkpoint?.summary).not.toContain("`sessions_history`");
  });

  it("reports the call's usage under the session's key and keeps the summary call's figures on the checkpoint", async () => {
    const reports: SystemUsageReport[] = [];
    setSystemUsageSink((report) => reports.push(report));
    try {
      const { call } = setup({ sessionKey: "agent:main:aa:chat", authProfileId: "anthropic:work" });

      const checkpoint = await call();

      expect(reports).toMatchObject([
        {
          purpose: "compaction",
          sessionKey: "agent:main:aa:chat",
          accountProfileId: "anthropic:work",
          cacheReadTokens: 69_000,
        },
      ]);
      expect(checkpoint?.usage).toEqual({ input: 100, output: 50, cacheRead: 69_000, cacheWrite: 0 });
    } finally {
      setSystemUsageSink(null);
    }
  });

  it("holds the in-flight flag for the length of the call and drops it afterwards", async () => {
    const { call, flag, inFlightDuringCall } = setup();

    await call();

    expect(inFlightDuringCall()).toBe(true);
    expect(flag).toEqual([true, false]);
  });

  it("drops the in-flight flag when the call fails", async () => {
    const { call, flag } = setup({
      answer: () => {
        throw new Error("socket hang up");
      },
    });

    expect(await call()).toBeUndefined();
    expect(flag).toEqual([true, false]);
  });

  it("gives nothing when the kept part cannot be tied to a transcript entry", async () => {
    const { call } = setup({ entries: () => [] });

    expect(await call()).toBeUndefined();
  });

  it.each([
    "anthropic-messages",
    "bedrock-converse-stream",
    "openai-responses",
    "openai-codex-responses",
    "openai-completions",
    "google-generative-ai",
    "ollama",
    "azure-openai-responses",
    "google-vertex",
    "mistral-conversations",
    "pi-messages",
  ])("makes the call on %s, which sends a whole request each time", async (api) => {
    const { call, streamFunction } = setup({ api });

    expect(await call()).toBeDefined();
    expect(streamFunction).toHaveBeenCalledTimes(1);
  });

  it("makes the call on an API nobody has read, as its stream is handed the whole context", async () => {
    const { call, streamFunction } = setup({ api: "operator-custom-api", transport: "auto" });

    expect(await call()).toBeDefined();
    expect(streamFunction).toHaveBeenCalledTimes(1);
    // No stream declared state, so nothing is added to the turn's own options.
    expect((streamFunction.mock.calls[0] as unknown[])[2]).toMatchObject({ transport: "auto" });
  });

  it("asks a turn's OpenAI WebSocket stream for a whole request over HTTP", async () => {
    const { call, streamFunction } = setup({
      api: "openai-responses",
      turnTransport: OPENAI_WEBSOCKET_CACHE_CALL_TRANSPORT,
      transport: "auto",
    });

    expect(await call()).toBeDefined();
    expect((streamFunction.mock.calls[0] as unknown[])[2]).toMatchObject({ transport: "sse" });
  });

  it("leaves the turn's own transport option alone on every other transport", async () => {
    const { call, streamFunction } = setup({ api: "openai-responses", transport: "auto" });

    expect(await call()).toBeDefined();
    expect((streamFunction.mock.calls[0] as unknown[])[2]).toMatchObject({ transport: "auto" });
  });

  it.each<{ name: string; compaction: AgentCompactionConfig }>([
    { name: "custom instructions", compaction: { customInstructions: "Keep invoice numbers." } },
    { name: "report instructions", compaction: { reportInstructions: "List every decision." } },
    { name: "identifier instructions", compaction: { identifierInstructions: "Keep ticket ids." } },
    { name: "an identifier policy other than strict", compaction: { identifierPolicy: "off" } },
    { name: "the quality guard", compaction: { qualityGuard: { enabled: true } } },
  ])("leaves a session with $name to the separate compactor, which applies them", async ({ compaction }) => {
    const { call, streamFunction } = setup();

    expect(await call(compaction)).toBeUndefined();
    expect(streamFunction).not.toHaveBeenCalled();
  });

  it("still makes the call under the default settings and a size target", async () => {
    const { call, streamFunction } = setup();

    expect(await call({ identifierPolicy: "strict", summary: { tokens: 4_000 } })).toBeDefined(); // secret-scan-ok -- token target
    expect(streamFunction).toHaveBeenCalledTimes(1);
  });

  it("asks for the summary size the session's settings give, and leaves its reply room", async () => {
    const { call, streamFunction } = setup();

    // A 40,000-token room cuts at the 50,000 request: the 70,000 one leaves too little of 100,000.
    const checkpoint = await call(undefined, { targetTokens: 30_000, replyRoomTokens: 40_000 }); // secret-scan-ok -- token count

    const context = (streamFunction.mock.calls[0] as unknown[] | undefined)?.[1] as
      | { messages: Array<{ role: string; content: unknown }> }
      | undefined;
    expect(JSON.stringify(context?.messages.at(-1)?.content)).toContain("30,000 tokens");
    expect(checkpoint?.firstKeptEntryId).toBe("e-1");
  });
});
