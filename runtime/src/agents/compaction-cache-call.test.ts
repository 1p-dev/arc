import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Context, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { captureVerboseLogs } from "../../test/helpers/extensions/log-capture.js";
import {
  CACHE_CALL_MAX_ATTEMPTS,
  CACHE_CALL_TOOL_REFUSAL,
  runCompactionCacheCall,
  type CacheCallAgent,
} from "./compaction-cache-call.js";
import { mergeConsecutiveUserMessages } from "./pi-embedded-helpers/turns.js";
import type { PromptCacheLifetime } from "./pi-embedded-runner/prompt-cache-lifetime.js";
import { carriesEphemeralModelContent, getEphemeralModelContent } from "./pi-embedded-runner/trailing-model-context.js";
import { rememberInternalServedAccount } from "./providers/served-model-capture.js";
import { setSystemUsageSink, type SystemUsageReport } from "./usage-sink.js";

const MODEL = { provider: "anthropic", id: "fixture-flagship" };
const NOW = 2_000_000_000;
const INSTRUCTION = "player-one-compaction-purpose:cache-call-v1\n\nSummarize.";
const SUMMARY = "## Goal\n- finish the report\n\n## Next steps\n- send it";

function reply(promptTokens: number, extra: Record<string, unknown> = {}): AgentMessage {
  return {
    role: "assistant",
    provider: MODEL.provider,
    model: MODEL.id,
    stopReason: "toolUse",
    content: [{ type: "toolCall", id: `call_${promptTokens}`, name: "read", arguments: {} }],
    usage: { input: 10, cacheRead: promptTokens - 10, cacheWrite: 0, output: 5 },
    timestamp: NOW - 1_000,
    ...extra,
  } as unknown as AgentMessage;
}

function toolResult(id: string): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName: "read",
    content: [{ type: "text", text: "out" }],
  } as unknown as AgentMessage;
}

/** One long run on a 100,000-token window: requests of 50k, 70k and 90k tokens. */
function conversation(): AgentMessage[] {
  return [
    { role: "user", content: "write the report", timestamp: NOW - 60_000 } as AgentMessage,
    reply(50_000),
    toolResult("call_50000"),
    reply(70_000),
    toolResult("call_70000"),
    reply(90_000),
    toolResult("call_90000"),
  ];
}

function answer(extra: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    provider: MODEL.provider,
    model: MODEL.id,
    stopReason: "stop",
    content: [{ type: "text", text: SUMMARY }],
    usage: { input: 900, cacheRead: 69_000, cacheWrite: 0, output: 400, totalTokens: 70_300 },
    timestamp: NOW,
    ...extra,
  } as unknown as AssistantMessage;
}

type Call = { model: unknown; context: Context; options: SimpleStreamOptions | undefined };

function makeAgent(answers: Array<AssistantMessage | Error>, messages = conversation()) {
  const calls: Call[] = [];
  const transformContext = vi.fn(async (input: AgentMessage[]) => input);
  const agent = {
    state: { systemPrompt: "SYSTEM", model: MODEL, thinkingLevel: "high", tools: [{ name: "read" }], messages },
    convertToLlm: (input: AgentMessage[]) => input,
    transformContext,
    streamFunction: (model: unknown, context: Context, options?: SimpleStreamOptions) => {
      calls.push({ model, context, options });
      const next = answers.shift();
      if (!next) {
        throw new Error("no scripted answer left");
      }
      if (next instanceof Error) {
        throw next;
      }
      return { result: async () => next };
    },
    getApiKey: async () => "key-for-test",
    onPayload: () => undefined,
    onResponse: undefined,
    sessionId: "session-1",
    thinkingBudgets: { high: 4_096 },
    transport: "sse",
    maxRetryDelayMs: 1_000,
  } as unknown as CacheCallAgent;
  return { agent, calls, transformContext, messages };
}

function run(
  agent: CacheCallAgent,
  signal = new AbortController().signal,
  cacheLifetime: PromptCacheLifetime = "unknown",
  replyRoomTokens = 20_000,
) {
  return runCompactionCacheCall({
    agent,
    contextWindowTokens: 100_000,
    instruction: INSTRUCTION,
    estimatedInstructionTokens: 1_000,
    replyRoomTokens,
    cacheLifetime,
    signal,
    now: () => NOW,
  });
}

function textOf(message: unknown): string {
  const content = (message as { content?: unknown }).content;
  return Array.isArray(content)
    ? content.map((block) => (block as { text?: string }).text ?? "").join("")
    : String(content);
}

describe("runCompactionCacheCall", () => {
  it("sends the conversation up to an earlier request, with the instruction as the last message", async () => {
    const { agent, calls, messages } = makeAgent([answer()]);

    const result = await run(agent);

    // 70,000 is the latest request that leaves 21,400 of 100,000 free.
    expect(result).toEqual({
      ok: true,
      summary: SUMMARY,
      firstKeptMessage: messages[3],
      prefixTokens: 70_000,
      attempts: 1,
      usage: { input: 900, output: 400, cacheRead: 69_000, cacheWrite: 0 },
    });
    expect(calls).toHaveLength(1);
    const sent = calls[0].context.messages as unknown[];
    expect(sent.slice(0, 3)).toEqual(messages.slice(0, 3));
    expect(sent).toHaveLength(4);
    expect((sent[3] as { role?: string }).role).toBe("user");
    expect(textOf(sent[3])).toBe(INSTRUCTION);
  });

  it("leaves the reply room the session's summary size gives, so a larger summary cuts further back", async () => {
    const { agent, messages } = makeAgent([answer()]);

    // A 30,000-token summary leaves 40,000 for the reply: 70,000 no longer leaves
    // 41,400 of 100,000 free, and 50,000 does.
    const result = await run(agent, undefined, "unknown", 40_000);

    expect(result).toMatchObject({ ok: true, firstKeptMessage: messages[1], prefixTokens: 50_000 });
  });

  it("sends the turn's own system prompt, tools, model and options", async () => {
    const { agent, calls } = makeAgent([answer()]);

    await run(agent);

    expect(calls[0].model).toBe(MODEL);
    expect(calls[0].context.systemPrompt).toBe("SYSTEM");
    expect(calls[0].context.tools).toEqual([{ name: "read" }]);
    expect(calls[0].options).toMatchObject({
      reasoning: "high",
      sessionId: "session-1",
      transport: "sse",
      thinkingBudgets: { high: 4_096 },
      maxRetryDelayMs: 1_000,
      apiKey: "key-for-test", // secret-scan-ok -- test fixture
    });
    expect(calls[0].options?.onPayload).toBe(agent.onPayload);
  });

  it("passes the cut conversation through the turn's own transform before it is sent", async () => {
    const { agent, transformContext } = makeAgent([answer()]);

    await run(agent);

    expect(transformContext).toHaveBeenCalledTimes(1);
    expect(transformContext.mock.calls[0][0]).toHaveLength(4);
  });

  it("marks the instruction as this call's alone, so it is never merged or given the cache marker", async () => {
    const { agent, calls } = makeAgent([answer()]);

    await run(agent);

    expect(getEphemeralModelContent(calls[0].context)).toEqual([INSTRUCTION]);
  });

  it("keeps the instruction apart from a user message that ends the cut conversation", async () => {
    const messages = [
      { role: "user", content: "write the report", timestamp: NOW - 60_000 } as AgentMessage,
      reply(50_000, { stopReason: "stop", content: [{ type: "text", text: "draft" }] }),
      { role: "user", content: "add a summary section", timestamp: NOW - 30_000 } as AgentMessage,
      reply(70_000, { stopReason: "stop", content: [{ type: "text", text: "done" }] }),
    ];
    const { agent, calls } = makeAgent([answer()], messages);

    await run(agent);

    // What the attempt's stream chain does with consecutive user messages: the
    // registered instruction is the one it must leave alone, or the message
    // the provider cached before it would change.
    const context = calls[0].context;
    const ephemeral = getEphemeralModelContent(context) ?? [];
    const merged = mergeConsecutiveUserMessages(context.messages as AgentMessage[], {
      keepApart: (message) => carriesEphemeralModelContent(message, ephemeral),
    });
    expect(merged).toHaveLength(4);
    expect(textOf(merged[2])).toBe("add a summary section");
    expect(textOf(merged[3])).toBe(INSTRUCTION);
    // Without the registration the two would be one message.
    expect(mergeConsecutiveUserMessages(context.messages as AgentMessage[])).toHaveLength(3);
  });

  it("leaves the session's own messages untouched", async () => {
    const { agent, messages } = makeAgent([answer()]);
    const before = messages.slice();

    await run(agent);

    expect(agent.state.messages).toEqual(before);
  });

  it("cuts further back by what was over when the provider refuses the call and states its figures", async () => {
    const refusal = answer({
      stopReason: "error",
      errorMessage: "prompt is too long: 110000 tokens > 100000 maximum",
      content: [],
    });
    const { agent, calls, messages } = makeAgent([refusal, answer()]);

    const result = await run(agent);

    expect(result).toMatchObject({ ok: true, firstKeptMessage: messages[1], prefixTokens: 50_000, attempts: 2 });
    expect(calls[1].context.messages).toHaveLength(2);
  });

  it("cuts further back when the reply is cut off for length, since a summary that stops part-way is no summary", async () => {
    const { agent, messages } = makeAgent([answer({ stopReason: "length" }), answer()]);

    const result = await run(agent);

    expect(result).toMatchObject({ ok: true, firstKeptMessage: messages[1], attempts: 2 });
  });

  it("answers a reply that calls a tool once, at the same cut, and takes the summary that follows", async () => {
    const stray = answer({
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: "c", name: "read", arguments: {} }] as never,
    });
    const { agent, calls } = makeAgent([stray, answer()]);

    expect(await run(agent)).toMatchObject({ ok: true, summary: SUMMARY, attempts: 2 });
    expect(calls).toHaveLength(2);
    const [first, second] = calls.map((call) => call.context.messages);
    // The conversation and the instruction are sent as before, so the cache still holds them.
    expect(second.slice(0, first.length)).toEqual(first);
    // The stray reply, the refusal, then the instruction again, which the reply answers.
    expect(second.slice(first.length)).toMatchObject([
      { role: "assistant", stopReason: "toolUse" },
      {
        role: "toolResult",
        toolCallId: "c",
        isError: true,
        content: [{ type: "text", text: CACHE_CALL_TOOL_REFUSAL }],
      },
      { role: "user", content: [{ type: "text", text: INSTRUCTION }] },
    ]);
  });

  it("fails on a second reply that calls a tool", async () => {
    const stray = () =>
      answer({ stopReason: "toolUse", content: [{ type: "toolCall", id: "c", name: "read", arguments: {} }] as never });
    const { agent, calls } = makeAgent([stray(), stray(), answer()]);

    expect(await run(agent)).toEqual({ ok: false, reason: "tool_call", attempts: 2 });
    expect(calls).toHaveLength(2);
  });

  it.each([
    {
      name: "a reply that carries on with the work and has no summary heading",
      reply: answer({ content: [{ type: "text", text: "Sure, continuing with the report." }] as never }),
      reason: "no_heading",
    },
    {
      name: "a provider error that is not about size",
      reply: answer({ stopReason: "error", errorMessage: "overloaded_error", content: [] }),
      reason: "provider_error",
    },
    { name: "an aborted call", reply: answer({ stopReason: "aborted", content: [] }), reason: "aborted" },
  ])("fails without another try on $name", async ({ reply: scripted, reason }) => {
    const { agent, calls } = makeAgent([scripted, answer()]);

    expect(await run(agent)).toEqual({ ok: false, reason, attempts: 1 });
    expect(calls).toHaveLength(1);
  });

  it("fails when the stream function throws, and never throws itself", async () => {
    const { agent } = makeAgent([new Error("socket hang up")]);

    expect(await run(agent)).toEqual({ ok: false, reason: "call_failed", attempts: 1 });
  });

  it("declines without a call when no earlier request leaves the room", async () => {
    const { agent, calls } = makeAgent([answer()], [conversation()[0], reply(95_000), toolResult("x")]);

    expect(await run(agent)).toEqual({ ok: false, reason: "no_request_leaves_room", attempts: 0 });
    expect(calls).toHaveLength(0);
  });

  it("declines once every earlier request has been tried", async () => {
    const cutOff = () => answer({ stopReason: "length" });
    const { agent, calls } = makeAgent([cutOff(), cutOff(), cutOff(), answer()]);

    const result = await run(agent);

    // Two cuts exist (before the 70k and the 50k request); the third try has none left.
    expect(result).toEqual({ ok: false, reason: "no_request_leaves_room", attempts: 2 });
    expect(calls.length).toBeLessThanOrEqual(CACHE_CALL_MAX_ATTEMPTS);
  });

  it("does not start when the run is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const { agent, calls } = makeAgent([answer()]);

    expect(await run(agent, controller.signal)).toEqual({ ok: false, reason: "aborted", attempts: 0 });
    expect(calls).toHaveLength(0);
  });
});

describe("how far back the call may cut on the route's cache", () => {
  const HOUR = 60 * 60_000;
  const TWENTY_MINUTES = 20 * 60_000;

  /** The conversation with every request sent twenty minutes ago. */
  function twentyMinutesOld(): AgentMessage[] {
    return conversation().map((message) =>
      message.role === "assistant" ? ({ ...message, timestamp: NOW - TWENTY_MINUTES } as AgentMessage) : message,
    );
  }

  it("on a one-hour route, makes the call at a request twenty minutes old and logs it as expected warm", async () => {
    const logs = captureVerboseLogs();
    try {
      const { agent, calls, messages } = makeAgent([answer()], twentyMinutesOld());

      const result = await run(agent, undefined, HOUR);

      expect(result).toMatchObject({ ok: true, summary: SUMMARY, firstKeptMessage: messages[3], attempts: 1 });
      expect(calls).toHaveLength(1);
      const attemptLine = logs
        .text()
        .split("\n")
        .find((line) => line.includes("evt=compaction_cache_call_attempt"));
      expect(attemptLine).toContain("outcome=summary");
      expect(attemptLine).toContain("expectedCache=warm");
      expect(attemptLine).toContain(`requestAgeMs=${TWENTY_MINUTES}`);
      expect(attemptLine).toContain(`cacheLifetime=${HOUR}`);
    } finally {
      logs.restore();
    }
  });

  it("where the route's lifetime is unknown, declines the same cut as cold and makes no call", async () => {
    const { agent, calls } = makeAgent([answer()], twentyMinutesOld());

    expect(await run(agent)).toEqual({ ok: false, reason: "cache_cold", attempts: 0 });
    expect(calls).toHaveLength(0);
  });

  it("on a route with no cache, makes the call however old the request, and logs that no read is expected", async () => {
    const logs = captureVerboseLogs();
    try {
      const { agent, calls } = makeAgent([answer()], twentyMinutesOld());

      expect(await run(agent, undefined, "none")).toMatchObject({ ok: true, attempts: 1 });
      expect(calls).toHaveLength(1);
      expect(logs.text()).toContain("expectedCache=none");
    } finally {
      logs.restore();
    }
  });

  it("reports each attempt's usage under the session's key, and returns the summary attempt's", async () => {
    const reports: SystemUsageReport[] = [];
    setSystemUsageSink((report) => reports.push(report));
    try {
      // The first reply is cut off, so a second attempt makes the summary.
      const { agent } = makeAgent([
        answer({ stopReason: "length", usage: { input: 50, cacheRead: 60_000, cacheWrite: 7, output: 20 } } as never),
        answer(),
      ]);

      const result = await runCompactionCacheCall({
        agent,
        contextWindowTokens: 100_000,
        instruction: INSTRUCTION,
        estimatedInstructionTokens: 1_000,
        replyRoomTokens: 20_000,
        cacheLifetime: "unknown",
        signal: new AbortController().signal,
        now: () => NOW,
        sessionKey: "agent:main:aa:chat",
      });

      expect(reports.map((report) => report.sessionKey)).toEqual(["agent:main:aa:chat", "agent:main:aa:chat"]);
      expect(reports[1]).toMatchObject({ purpose: "compaction", cacheReadTokens: 69_000, inputTokens: 900 });
      expect(result).toMatchObject({
        ok: true,
        attempts: 2,
        usage: { input: 900, output: 400, cacheRead: 69_000, cacheWrite: 0 },
      });
    } finally {
      setSystemUsageSink(null);
    }
  });

  it("reports usage with no session key when the caller gives none", async () => {
    const reports: SystemUsageReport[] = [];
    setSystemUsageSink((report) => reports.push(report));
    try {
      const { agent } = makeAgent([answer()]);

      await run(agent);

      expect(reports).toHaveLength(1);
      expect(reports[0]).not.toHaveProperty("sessionKey");
      expect(reports[0]).not.toHaveProperty("accountProfileId");
      expect(reports[0]).not.toHaveProperty("routerTrace");
    } finally {
      setSystemUsageSink(null);
    }
  });

  it("carries the served account and router trace onto the system usage report", async () => {
    const reports: SystemUsageReport[] = [];
    setSystemUsageSink((report) => reports.push(report));
    try {
      const trace = { authIndex: "8640a1b2c3d4e5f6", requestId: "019c2a7e-4b1d-7f3a-9e2c-5d8b6a4f1e0c" };
      const servedMessage = answer({ routerTrace: trace } as Partial<AssistantMessage>);
      rememberInternalServedAccount(servedMessage, "anthropic:via:cliproxy:a5");
      const { agent } = makeAgent([servedMessage]);

      await runCompactionCacheCall({
        agent,
        contextWindowTokens: 100_000,
        instruction: INSTRUCTION,
        estimatedInstructionTokens: 1_000,
        replyRoomTokens: 20_000,
        cacheLifetime: "unknown",
        signal: new AbortController().signal,
        now: () => NOW,
        sessionKey: "agent:main:aa:chat",
        authProfileId: "anthropic:fallback",
      });

      // The transport seam's served account takes precedence over the fallback parameter.
      expect(reports).toMatchObject([
        {
          purpose: "compaction",
          sessionKey: "agent:main:aa:chat",
          accountProfileId: "anthropic:via:cliproxy:a5",
          routerTrace: trace,
          routerProvider: "cliproxy",
        },
      ]);
    } finally {
      setSystemUsageSink(null);
    }
  });

  it("falls back to authProfileId when the stream message carries no internal served account", async () => {
    const reports: SystemUsageReport[] = [];
    setSystemUsageSink((report) => reports.push(report));
    try {
      const { agent } = makeAgent([answer()]);

      await runCompactionCacheCall({
        agent,
        contextWindowTokens: 100_000,
        instruction: INSTRUCTION,
        estimatedInstructionTokens: 1_000,
        replyRoomTokens: 20_000,
        cacheLifetime: "unknown",
        signal: new AbortController().signal,
        now: () => NOW,
        authProfileId: "anthropic:work",
      });

      expect(reports).toMatchObject([{ purpose: "compaction", accountProfileId: "anthropic:work" }]);
      expect(reports[0]).not.toHaveProperty("routerTrace");
    } finally {
      setSystemUsageSink(null);
    }
  });

  it("keeps the provider's reasoning token count on the usage record and logs it when present", async () => {
    const logs = captureVerboseLogs();
    try {
      const { agent } = makeAgent([
        answer({
          usage: {
            input: 1_843,
            cacheRead: 729_059,
            cacheWrite: 0,
            output: 28_123,
            reasoning: 11_436,
            totalTokens: 759_025,
          },
        } as never),
      ]);

      const result = await run(agent);

      expect(result).toMatchObject({
        ok: true,
        usage: { input: 1_843, output: 28_123, cacheRead: 729_059, cacheWrite: 0, reasoning: 11_436 },
      });
      expect(logs.text()).toContain("output=28123");
      expect(logs.text()).toContain("reasoning=11436");
    } finally {
      logs.restore();
    }
  });

  it("omits reasoning on the usage record when the provider does not report it", async () => {
    const { agent } = makeAgent([answer()]);

    const result = await run(agent);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.usage).not.toHaveProperty("reasoning");
    }
  });
});
