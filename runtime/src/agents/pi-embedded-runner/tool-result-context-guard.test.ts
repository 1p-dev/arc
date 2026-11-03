import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { castAgentMessage } from "../test-helpers/agent-message-fixtures.js";
import { sanitizeToolCallIdsForCloudCodeAssist } from "../tool-call-id.js";
import {
  CONTEXT_LIMIT_TRUNCATION_NOTICE,
  PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER,
  installToolResultContextGuard,
  rememberedTrimPosition,
  resetToolResultContextGuardStateForTest,
} from "./tool-result-context-guard.js";

afterEach(() => {
  resetToolResultContextGuardStateForTest();
});

function makeUser(text: string): AgentMessage {
  return castAgentMessage({
    role: "user",
    content: text,
    timestamp: Date.now(),
  });
}

function makeToolResult(id: string, text: string): AgentMessage {
  return castAgentMessage({
    role: "toolResult",
    toolCallId: id,
    toolName: "read",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: Date.now(),
  });
}

function makeLegacyToolResult(id: string, text: string): AgentMessage {
  return castAgentMessage({
    role: "tool",
    tool_call_id: id,
    tool_name: "read",
    content: text,
  });
}

function makeToolResultWithDetails(id: string, text: string, detailText: string): AgentMessage {
  return castAgentMessage({
    role: "toolResult",
    toolCallId: id,
    toolName: "read",
    content: [{ type: "text", text }],
    details: {
      truncation: {
        truncated: true,
        outputLines: 100,
        content: detailText,
      },
    },
    isError: false,
    timestamp: Date.now(),
  });
}

function getToolResultText(msg: AgentMessage): string {
  const content = (msg as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return "";
  }
  const block = content.find(
    (entry) => entry && typeof entry === "object" && (entry as { type?: string }).type === "text",
  ) as { text?: string } | undefined;
  return typeof block?.text === "string" ? block.text : "";
}

function makeGuardableAgent(
  transformContext?: (messages: AgentMessage[], signal: AbortSignal) => AgentMessage[] | Promise<AgentMessage[]>,
) {
  return { transformContext };
}

function makeTwoToolResultOverflowContext(): AgentMessage[] {
  return [
    makeUser("u".repeat(2_000)),
    makeToolResult("call_old", "x".repeat(1_000)),
    makeToolResult("call_new", "y".repeat(1_000)),
  ];
}

async function applyGuardToContext(
  agent: { transformContext?: (messages: AgentMessage[], signal: AbortSignal) => unknown },
  contextForNextCall: AgentMessage[],
): Promise<AgentMessage[]> {
  installToolResultContextGuard({
    agent,
    contextWindowTokens: 1_000,
  });
  const transformed = await agent.transformContext?.(contextForNextCall, new AbortController().signal);
  if (!Array.isArray(transformed)) {
    throw new Error("expected transformed provider context");
  }
  return transformed as AgentMessage[];
}

function expectCompactedToolResultsWithoutContextNotice(
  contextForNextCall: AgentMessage[],
  oldIndex: number,
  newIndex: number,
) {
  const oldResultText = getToolResultText(contextForNextCall[oldIndex]);
  const newResultText = getToolResultText(contextForNextCall[newIndex]);
  expect(oldResultText).toBe(PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
  expect(newResultText).toBe(PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
  expect(newResultText).not.toContain(CONTEXT_LIMIT_TRUNCATION_NOTICE);
}

describe("installToolResultContextGuard", () => {
  it("compacts oldest-first when total context overflows, even if each result fits individually", async () => {
    const agent = makeGuardableAgent();
    const contextForNextCall = makeTwoToolResultOverflowContext();
    const transformed = await applyGuardToContext(agent, contextForNextCall);

    expect(transformed).not.toBe(contextForNextCall);
    expect(transformed[1]).not.toBe(contextForNextCall[1]);
    expectCompactedToolResultsWithoutContextNotice(transformed, 1, 2);
    expect(getToolResultText(contextForNextCall[1])).toBe("x".repeat(1_000));
    expect(getToolResultText(contextForNextCall[2])).toBe("y".repeat(1_000));
  });

  it("keeps compacting oldest-first until context is back under budget", async () => {
    const agent = makeGuardableAgent();

    installToolResultContextGuard({
      agent,
      contextWindowTokens: 1_000,
    });

    const contextForNextCall = [
      makeUser("u".repeat(2_200)),
      makeToolResult("call_1", "a".repeat(800)),
      makeToolResult("call_2", "b".repeat(800)),
      makeToolResult("call_3", "c".repeat(800)),
    ];

    const transformed = (await agent.transformContext?.(
      contextForNextCall,
      new AbortController().signal,
    )) as AgentMessage[];

    const first = getToolResultText(transformed[1]);
    const second = getToolResultText(transformed[2]);
    const third = getToolResultText(transformed[3]);

    expect(first).toBe(PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
    expect(second).toBe(PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
    expect(third).toBe(PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
    expect(getToolResultText(contextForNextCall[1])).toBe("a".repeat(800));
    expect(getToolResultText(contextForNextCall[2])).toBe("b".repeat(800));
    expect(getToolResultText(contextForNextCall[3])).toBe("c".repeat(800));
  });

  it("survives repeated large tool results by compacting older outputs before later turns", async () => {
    const agent = makeGuardableAgent();

    installToolResultContextGuard({
      agent,
      contextWindowTokens: 100_000,
    });

    const contextForNextCall: AgentMessage[] = [makeUser("stress")];
    let providerContext: AgentMessage[] = [];
    for (let i = 1; i <= 4; i++) {
      contextForNextCall.push(makeToolResult(`call_${i}`, String(i).repeat(95_000)));
      providerContext = (await agent.transformContext?.(
        contextForNextCall,
        new AbortController().signal,
      )) as AgentMessage[];
    }

    const toolResultTexts = providerContext
      .filter((msg) => msg.role === "toolResult")
      .map((msg) => getToolResultText(msg as AgentMessage));
    const sourceToolResultTexts = contextForNextCall
      .filter((msg) => msg.role === "toolResult")
      .map((msg) => getToolResultText(msg as AgentMessage));

    expect(toolResultTexts[0]).toBe(PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
    expect(toolResultTexts[3]?.length).toBe(95_000);
    expect(toolResultTexts.join("\n")).not.toContain(CONTEXT_LIMIT_TRUNCATION_NOTICE);
    expect(sourceToolResultTexts.map((text) => text.length)).toEqual([95_000, 95_000, 95_000, 95_000]);
  });

  it("truncates an individually oversized tool result with a context-limit notice", async () => {
    const agent = makeGuardableAgent();

    installToolResultContextGuard({
      agent,
      contextWindowTokens: 1_000,
    });

    const contextForNextCall = [makeToolResult("call_big", "z".repeat(5_000))];

    const transformed = (await agent.transformContext?.(
      contextForNextCall,
      new AbortController().signal,
    )) as AgentMessage[];

    const newResultText = getToolResultText(transformed[0]);
    expect(newResultText.length).toBeLessThan(5_000);
    expect(newResultText).toContain(CONTEXT_LIMIT_TRUNCATION_NOTICE);
    expect(getToolResultText(contextForNextCall[0])).toBe("z".repeat(5_000));
  });

  it("keeps compacting oldest-first until overflow clears, including the newest tool result when needed", async () => {
    const agent = makeGuardableAgent();

    installToolResultContextGuard({
      agent,
      contextWindowTokens: 1_000,
    });

    const contextForNextCall = [
      makeUser("u".repeat(2_600)),
      makeToolResult("call_old", "x".repeat(700)),
      makeToolResult("call_new", "y".repeat(1_000)),
    ];

    const transformed = (await agent.transformContext?.(
      contextForNextCall,
      new AbortController().signal,
    )) as AgentMessage[];
    expectCompactedToolResultsWithoutContextNotice(transformed, 1, 2);
    expect(getToolResultText(contextForNextCall[1])).toBe("x".repeat(700));
    expect(getToolResultText(contextForNextCall[2])).toBe("y".repeat(1_000));
  });

  it("wraps an existing transformContext and guards the transformed output", async () => {
    const agent = makeGuardableAgent((messages) => {
      return messages.map((msg) =>
        castAgentMessage({
          ...(msg as unknown as Record<string, unknown>),
        }),
      );
    });
    const contextForNextCall = makeTwoToolResultOverflowContext();
    const transformed = await applyGuardToContext(agent, contextForNextCall);

    expect(transformed).not.toBe(contextForNextCall);
    const transformedMessages = transformed;
    const oldResultText = getToolResultText(transformedMessages[1]);
    expect(oldResultText).toBe(PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
    expect(getToolResultText(contextForNextCall[1])).toBe("x".repeat(1_000));
  });

  it("reports the existing pre-call estimate and reuses one cache across passes", async () => {
    const agent = makeGuardableAgent();
    const onContextEstimate = vi.fn();
    installToolResultContextGuard({
      agent,
      contextWindowTokens: 100_000,
      onContextEstimate,
    });
    const contextForNextCall = [makeUser("stable"), makeToolResult("call_1", "small")];

    const firstProviderContext = (await agent.transformContext?.(
      contextForNextCall,
      new AbortController().signal,
    )) as AgentMessage[];
    await agent.transformContext?.(contextForNextCall, new AbortController().signal);

    expect(onContextEstimate).toHaveBeenCalledTimes(2);
    expect(onContextEstimate.mock.calls[0]?.[0]).toMatchObject({
      messages: firstProviderContext,
      estimatedContextChars: expect.any(Number),
    });
    expect(firstProviderContext).not.toBe(contextForNextCall);
    expect(firstProviderContext[1]).not.toBe(contextForNextCall[1]);
    expect(onContextEstimate.mock.calls[1]?.[0]?.estimateCache).toBe(
      onContextEstimate.mock.calls[0]?.[0]?.estimateCache,
    );
  });

  it("handles legacy role=tool string outputs when enforcing context budget", async () => {
    const agent = makeGuardableAgent();

    installToolResultContextGuard({
      agent,
      contextWindowTokens: 1_000,
    });

    const contextForNextCall = [
      makeUser("u".repeat(2_000)),
      makeLegacyToolResult("call_old", "x".repeat(1_000)),
      makeLegacyToolResult("call_new", "y".repeat(1_000)),
    ];

    const transformed = (await agent.transformContext?.(
      contextForNextCall,
      new AbortController().signal,
    )) as AgentMessage[];

    const oldResultText = (transformed[1] as { content?: unknown }).content;
    const newResultText = (transformed[2] as { content?: unknown }).content;

    expect(oldResultText).toBe(PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
    expect(newResultText).toBe(PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
    expect((contextForNextCall[1] as { content?: unknown }).content).toBe("x".repeat(1_000));
    expect((contextForNextCall[2] as { content?: unknown }).content).toBe("y".repeat(1_000));
  });

  it("drops details only from the bounded provider copy", async () => {
    const agent = makeGuardableAgent();

    installToolResultContextGuard({
      agent,
      contextWindowTokens: 1_000,
    });

    const contextForNextCall = [
      makeUser("u".repeat(2_600)),
      makeToolResultWithDetails("call_old", "x".repeat(900), "d".repeat(8_000)),
      makeToolResultWithDetails("call_new", "y".repeat(900), "d".repeat(8_000)),
    ];
    const sourceOldDetails = (contextForNextCall[1] as { details?: unknown }).details;
    const sourceNewDetails = (contextForNextCall[2] as { details?: unknown }).details;

    const transformed = (await agent.transformContext?.(
      contextForNextCall,
      new AbortController().signal,
    )) as AgentMessage[];

    const oldResult = transformed[1] as {
      details?: unknown;
    };
    const newResult = transformed[2] as {
      details?: unknown;
    };
    const oldResultText = getToolResultText(transformed[1]);
    const newResultText = getToolResultText(transformed[2]);

    expect(oldResultText).toBe(PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
    expect(newResultText).toBe(PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
    expect(oldResult.details).toBeUndefined();
    expect(newResult.details).toBeUndefined();
    expect(getToolResultText(contextForNextCall[1])).toBe("x".repeat(900));
    expect(getToolResultText(contextForNextCall[2])).toBe("y".repeat(900));
    expect((contextForNextCall[1] as { details?: unknown }).details).toBe(sourceOldDetails);
    expect((contextForNextCall[2] as { details?: unknown }).details).toBe(sourceNewDetails);
  });

  it("does not preempt an ordinary provider call when non-tool context exceeds 90 percent", async () => {
    const agent = makeGuardableAgent();
    const allowProviderOverflowConfirmation = vi.fn(() => false);

    installToolResultContextGuard({
      agent,
      contextWindowTokens: 1_000,
      allowProviderOverflowConfirmation,
    });

    const contextForNextCall = [makeUser("u".repeat(3_700)), makeToolResult("call_1", "small")];
    const transformed = await agent.transformContext?.(contextForNextCall, new AbortController().signal);

    expect(transformed).not.toBe(contextForNextCall);
    expect(allowProviderOverflowConfirmation).not.toHaveBeenCalled();
  });

  it("bounds tool results without preempting the provider call when other context dominates", async () => {
    const agent = makeGuardableAgent();

    installToolResultContextGuard({
      agent,
      contextWindowTokens: 1_000,
    });

    const contextForNextCall = [makeUser("u".repeat(3_700)), makeToolResult("call_old", "x".repeat(2_000))];

    const transformed = (await agent.transformContext?.(
      contextForNextCall,
      new AbortController().signal,
    )) as AgentMessage[];

    const toolResultText = getToolResultText(transformed[1]);
    expect(toolResultText).toBe(PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
    expect(getToolResultText(contextForNextCall[1])).toBe("x".repeat(2_000));
  });
});

/**
 * old tracker #783: the guard sized the chat from the transcript, not from the
 * request. It counted tool-result `details` (never sent) and weighted every
 * tool-result character twice, so a 244k-token chat on a 372k window read as
 * 2.7M chars against a 1.1M budget. It then freed exactly the excess, so every
 * call that grew the chat replaced one more old result, and each replacement
 * broke the provider's prefix cache.
 */
describe("installToolResultContextGuard sizes the request it sends (#783)", () => {
  const CODEX = { provider: "openai-codex", id: "gpt-5.6-sol" };
  const T0 = 1_750_000_000_000;

  function makeAssistantToolCall(id: string, timestamp: number, promptTokens?: number, model = CODEX): AgentMessage {
    return castAgentMessage({
      role: "assistant",
      api: "openai-codex-responses",
      provider: model.provider,
      model: model.id,
      content: [{ type: "toolCall", id, name: "read", arguments: { path: `/workspace/${id}.ts` } }],
      usage: {
        input: promptTokens === undefined ? 0 : Math.floor(promptTokens * 0.1),
        output: 120,
        cacheRead: promptTokens === undefined ? 0 : promptTokens - Math.floor(promptTokens * 0.1),
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp,
    });
  }

  function makeTimedToolResult(id: string, text: string, timestamp: number, detailsChars = 0): AgentMessage {
    return castAgentMessage({
      role: "toolResult",
      toolCallId: id,
      toolName: "read",
      content: [{ type: "text", text }],
      ...(detailsChars > 0 ? { details: { truncation: { content: "d".repeat(detailsChars) } } } : {}),
      isError: false,
      timestamp,
    });
  }

  function makeLogger() {
    const warn = vi.fn<(message: string) => void>();
    return { warn };
  }

  async function send(agent: { transformContext?: unknown }, messages: AgentMessage[]): Promise<AgentMessage[]> {
    const transform = agent.transformContext as (m: AgentMessage[], s: AbortSignal) => Promise<AgentMessage[]>;
    return await transform(messages, new AbortController().signal);
  }

  function placeholderCount(messages: AgentMessage[]): number {
    return messages.filter(
      (msg) => msg.role === "toolResult" && getToolResultText(msg) === PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER,
    ).length;
  }

  function sentChars(messages: AgentMessage[]): number {
    let chars = 0;
    for (const msg of messages) {
      const content = (msg as { content?: unknown }).content;
      if (typeof content === "string") {
        chars += content.length;
        continue;
      }
      for (const block of (content ?? []) as Array<Record<string, unknown>>) {
        if (block.type === "text" && typeof block.text === "string") {
          chars += block.text.length;
        } else if (block.type === "toolCall") {
          chars += JSON.stringify(block.arguments ?? {}).length;
        }
      }
    }
    return chars;
  }

  /** The chat in the issue: 114 tool results, 720,247 chars sent, 640,626 chars of details. */
  function buildIssueChat(options: { measuredPromptTokens?: number } = {}): AgentMessage[] {
    const results = 114;
    const textPer = Math.floor(720_247 / results);
    const detailsPer = Math.floor(640_626 / results);
    const messages: AgentMessage[] = [makeUser("Investigate the failing deploy and fix it.")];
    for (let i = 0; i < results; i++) {
      const last = i === results - 1;
      const text = "t".repeat(textPer + (last ? 720_247 - textPer * results : 0));
      const details = detailsPer + (last ? 640_626 - detailsPer * results : 0);
      const at = T0 + i * 1_000;
      messages.push(makeAssistantToolCall(`call_${i}`, at, last ? options.measuredPromptTokens : undefined));
      messages.push(makeTimedToolResult(`call_${i}`, text, at + 500, details));
    }
    return messages;
  }

  it("replays the issue: 720k chars sent and 640k of details on a 372k window is not trimmed", async () => {
    const chat = buildIssueChat({ measuredPromptTokens: 244_000 });
    const toolResults = chat.filter((msg) => msg.role === "toolResult");
    const textChars = toolResults.reduce((sum, msg) => sum + getToolResultText(msg).length, 0);
    const detailChars = toolResults.reduce(
      (sum, msg) => sum + JSON.stringify((msg as { details?: unknown }).details).length,
      0,
    );
    expect(toolResults).toHaveLength(114);
    expect(textChars).toBe(720_247);
    // The old arithmetic, kept here as the record of why it trimmed: (text + details) x 2 against
    // window x 4 x 0.75.
    expect((textChars + detailChars) * 2).toBeGreaterThan(372_000 * 4 * 0.75);

    for (const model of [CODEX, undefined]) {
      resetToolResultContextGuardStateForTest();
      const agent = makeGuardableAgent();
      const logger = makeLogger();
      installToolResultContextGuard({
        agent,
        contextWindowTokens: 372_000,
        charsPerToken: 4,
        fixedPromptTokens: () => 32_768,
        ...(model ? { model } : {}),
        sessionId: "issue-783",
        logger,
      });

      const sent = await send(agent, chat);

      expect(placeholderCount(sent)).toBe(0);
      expect(sent.map((msg) => getToolResultText(msg))).toEqual(chat.map((msg) => getToolResultText(msg)));
      expect(logger.warn).not.toHaveBeenCalled();
    }
  });

  it("never trims a chat whose sent size fits the window, however large its details", async () => {
    const agent = makeGuardableAgent();
    const logger = makeLogger();
    installToolResultContextGuard({ agent, contextWindowTokens: 10_000, charsPerToken: 4, logger });
    // 30k chars sent (7.5k tokens of a 10k window) beside 600k chars of details.
    const chat: AgentMessage[] = [makeUser("go")];
    for (let i = 0; i < 10; i++) {
      chat.push(makeTimedToolResult(`call_${i}`, "x".repeat(3_000), T0 + i, 60_000));
    }

    const sent = await send(agent, chat);

    expect(placeholderCount(sent)).toBe(0);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("trims once, down to the target, then keeps the history byte-stable while the chat grows", async () => {
    const agent = makeGuardableAgent();
    const logger = makeLogger();
    let lastEstimateChars = 0;
    installToolResultContextGuard({
      agent,
      contextWindowTokens: 100_000,
      charsPerToken: 4,
      model: CODEX,
      sessionId: "grows",
      logger,
      now: () => T0 + 100_000,
      onContextEstimate: ({ estimatedContextChars }) => {
        lastEstimateChars = estimatedContextChars;
      },
    });
    // 40 results of 10k chars: ~100k tokens against a 90k threshold.
    const chat: AgentMessage[] = [makeUser("go")];
    for (let i = 0; i < 40; i++) {
      chat.push(makeAssistantToolCall(`call_${i}`, T0 + i * 10));
      chat.push(makeTimedToolResult(`call_${i}`, "r".repeat(10_000), T0 + i * 10 + 5));
    }

    const first = await send(agent, chat);
    const trimmed = placeholderCount(first);
    expect(trimmed).toBeGreaterThan(0);
    // One pass, down to the target (54% of the window) and no further.
    expect(sentChars(first) / 4).toBeLessThanOrEqual(54_000);
    expect((sentChars(first) + 10_000) / 4).toBeGreaterThan(54_000);
    // Oldest first: the trimmed results are exactly the first `trimmed` ones.
    const firstToolTexts = first.filter((msg) => msg.role === "toolResult").map((msg) => getToolResultText(msg));
    expect(
      firstToolTexts.slice(0, trimmed).every((text) => text === PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER),
    ).toBe(true);
    expect(firstToolTexts.slice(trimmed).every((text) => text.length === 10_000)).toBe(true);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    // Three more calls, each growing the chat by a reply (whose usage measured the request just
    // sent) and a new result. None may trim again, and the prefix already sent must not change.
    const firstPrefix = JSON.stringify(first);
    let previousLength = first.length;
    for (let call = 1; call <= 3; call++) {
      const measured = Math.ceil(lastEstimateChars / 4) + 3_000;
      chat.push(makeAssistantToolCall(`grow_${call}`, T0 + 200_000 + call * 10, measured));
      chat.push(makeTimedToolResult(`grow_${call}`, "g".repeat(10_000), T0 + 200_000 + call * 10 + 5));

      const next = await send(agent, chat);

      expect(placeholderCount(next)).toBe(trimmed);
      expect(JSON.stringify(next.slice(0, first.length))).toBe(firstPrefix);
      expect(next.length).toBe(previousLength + 2);
      previousLength = next.length;
    }
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("logs one line naming what it trimmed, the size, the threshold, the window and the model", async () => {
    const agent = makeGuardableAgent();
    const logger = makeLogger();
    installToolResultContextGuard({
      agent,
      contextWindowTokens: 1_000,
      charsPerToken: 4,
      model: CODEX,
      sessionId: "logs",
      logger,
    });

    await send(agent, makeTwoToolResultOverflowContext());

    expect(logger.warn).toHaveBeenCalledTimes(1);
    const line = logger.warn.mock.calls[0]?.[0] ?? "";
    expect(line).toContain("[context-guard] trimmed 2 old tool result(s)");
    expect(line).toMatch(/freeing \d+ chars/);
    expect(line).toContain("request ~1000 tokens (estimated) > threshold 900 of a 1000-token window");
    expect(line).toContain("target 540");
    expect(line).toContain("model=openai-codex/gpt-5.6-sol");
    expect(line).toContain("session=logs");
  });

  it("keeps the trim across a new attempt in the same session, and decides afresh in another", async () => {
    const chat: AgentMessage[] = [makeUser("go")];
    for (let i = 0; i < 40; i++) {
      chat.push(makeTimedToolResult(`call_${i}`, "r".repeat(10_000), T0 + i));
    }
    const firstAgent = makeGuardableAgent();
    const remove = installToolResultContextGuard({
      agent: firstAgent,
      contextWindowTokens: 100_000,
      charsPerToken: 4,
      sessionId: "same-chat",
      logger: makeLogger(),
    });
    const first = await send(firstAgent, chat);
    remove();
    const trimmed = placeholderCount(first);
    expect(trimmed).toBeGreaterThan(0);

    // The next turn builds a new agent and a new guard. Shrinking what it sees must not undo the trim.
    const nextAgent = makeGuardableAgent();
    const nextLogger = makeLogger();
    installToolResultContextGuard({
      agent: nextAgent,
      contextWindowTokens: 100_000,
      charsPerToken: 4,
      sessionId: "same-chat",
      logger: nextLogger,
    });
    const smaller = [...chat.slice(0, 30), makeTimedToolResult("late", "small", T0 + 99)];
    const next = await send(nextAgent, smaller);
    expect(JSON.stringify(next.slice(0, trimmed + 1))).toBe(JSON.stringify(first.slice(0, trimmed + 1)));
    expect(nextLogger.warn).not.toHaveBeenCalled();

    const otherAgent = makeGuardableAgent();
    installToolResultContextGuard({
      agent: otherAgent,
      contextWindowTokens: 100_000,
      charsPerToken: 4,
      sessionId: "other-chat",
      logger: makeLogger(),
    });
    expect(placeholderCount(await send(otherAgent, smaller))).toBe(0);
  });

  describe("the previous reply's usage outranks the character estimate, in both directions", () => {
    // Window 10k tokens, threshold 9k. The history is 40k chars: an estimate of 10k tokens.
    function buildChat(measured: number, model = CODEX, summaryAt?: number): AgentMessage[] {
      const chat: AgentMessage[] = [makeUser("go")];
      if (summaryAt !== undefined) {
        chat.push(castAgentMessage({ role: "compactionSummary", summary: "s", tokensBefore: 1, timestamp: summaryAt }));
      }
      for (let i = 0; i < 4; i++) {
        chat.push(makeAssistantToolCall(`call_${i}`, T0 + i * 10, i === 3 ? measured : undefined, model));
        chat.push(makeTimedToolResult(`call_${i}`, "m".repeat(9_900), T0 + i * 10 + 5));
      }
      return chat;
    }

    async function trimsFor(chat: AgentMessage[]): Promise<number> {
      const agent = makeGuardableAgent();
      installToolResultContextGuard({
        agent,
        contextWindowTokens: 10_000,
        charsPerToken: 4,
        model: CODEX,
        logger: makeLogger(),
      });
      return placeholderCount(await send(agent, chat));
    }

    it("does not trim when the estimate is over but the measurement fits", async () => {
      expect(await trimsFor(buildChat(6_000))).toBe(0);
    });

    it("trims when the estimate fits but the measurement is over", async () => {
      const chat = buildChat(9_500);
      chat[chat.length - 1] = makeTimedToolResult("call_3", "m".repeat(100), T0 + 35);
      expect(sentChars(chat) / 4).toBeLessThan(9_000);
      expect(await trimsFor(chat)).toBeGreaterThan(0);
    });

    it("falls back to the estimate when the measurement came from another model", async () => {
      expect(await trimsFor(buildChat(6_000, { provider: "anthropic", id: "claude-sonnet-5" }))).toBeGreaterThan(0);
    });

    it("falls back to the estimate when the measurement predates a compaction", async () => {
      expect(await trimsFor(buildChat(6_000, CODEX, T0 + 1_000))).toBeGreaterThan(0);
    });
  });

  it("counts the fixed prompt when there is no measurement yet", async () => {
    // 3,200 chars of history is 800 tokens: under the 900 threshold alone, over it with the prompt.
    const chat = [
      makeUser("u".repeat(1_200)),
      makeToolResult("a", "a".repeat(1_000)),
      makeToolResult("b", "b".repeat(1_000)),
    ];
    const without = makeGuardableAgent();
    installToolResultContextGuard({
      agent: without,
      contextWindowTokens: 1_000,
      charsPerToken: 4,
      logger: makeLogger(),
    });
    expect(placeholderCount(await send(without, chat))).toBe(0);

    const withPrompt = makeGuardableAgent();
    installToolResultContextGuard({
      agent: withPrompt,
      contextWindowTokens: 1_000,
      charsPerToken: 4,
      fixedPromptTokens: () => 200,
      logger: makeLogger(),
    });
    expect(placeholderCount(await send(withPrompt, chat))).toBeGreaterThan(0);
  });

  describe("the cut survives what happens between runs (#82)", () => {
    // Window 100k tokens, threshold 90k, target 54k. 40 results of 10k chars is
    // 100k tokens, so the first run trims; 30 of them is 75k, which would not.
    function buildChat(id: (i: number) => string, results = 40): AgentMessage[] {
      const chat: AgentMessage[] = [makeUser("go")];
      for (let i = 0; i < results; i++) {
        chat.push(makeTimedToolResult(id(i), "r".repeat(10_000), T0 + i));
      }
      return chat;
    }

    async function trimFirstRun(chat: AgentMessage[], sessionId: string, at = T0 + 100_000): Promise<number> {
      const agent = makeGuardableAgent();
      const remove = installToolResultContextGuard({
        agent,
        contextWindowTokens: 100_000,
        charsPerToken: 4,
        model: CODEX,
        sessionId,
        logger: makeLogger(),
        now: () => at,
      });
      const trimmed = placeholderCount(await send(agent, chat));
      remove();
      expect(trimmed).toBeGreaterThan(0);
      return trimmed;
    }

    function installNextRun(
      sessionId: string,
      extra: Partial<Parameters<typeof installToolResultContextGuard>[0]> = {},
    ) {
      const agent = makeGuardableAgent();
      installToolResultContextGuard({
        agent,
        contextWindowTokens: 100_000,
        charsPerToken: 4,
        model: CODEX,
        sessionId,
        logger: makeLogger(),
        ...extra,
      });
      return agent;
    }

    it("keeps the cut when the next run loads the history with strict tool-call ids", async () => {
      // Anthropic's raw ids, as a result made during the run carries them,
      // each after the call that asked for it.
      const chat: AgentMessage[] = [makeUser("go")];
      for (let i = 0; i < 40; i++) {
        chat.push(makeAssistantToolCall(`toolu_01Run${i}`, T0 + i * 10));
        chat.push(makeTimedToolResult(`toolu_01Run${i}`, "r".repeat(10_000), T0 + i * 10 + 5));
      }
      const trimmed = await trimFirstRun(chat, "strict-ids");

      // The next run loads the transcript, and the history pipeline rewrites
      // the ids for the strict provider: `toolu_01Run18` becomes `toolu01Run18`.
      const reloaded = sanitizeToolCallIdsForCloudCodeAssist(chat.slice(0, 61), "strict");
      expect((reloaded[2] as { toolCallId?: string }).toolCallId).toBe("toolu01Run0");

      const next = await send(installNextRun("strict-ids"), reloaded);

      expect(placeholderCount(next)).toBe(trimmed);
    });

    it("does not trust a reply measured under a cut it can no longer resend", async () => {
      const cutAt = T0 + 100_000;
      await trimFirstRun(
        buildChat((i) => `call_${i}`),
        "lost-cut",
        cutAt,
      );

      // A history the cut's key cannot find, whose last reply measured the
      // trimmed request: 60k tokens, while what is about to go out is 100k.
      const history = buildChat((i) => `rewritten_${i}`);
      history.push(makeAssistantToolCall("after_cut", cutAt + 10, 60_000));
      history.push(makeTimedToolResult("after_cut", "small", cutAt + 20));

      const next = await send(installNextRun("lost-cut"), history);

      expect(placeholderCount(next)).toBeGreaterThan(0);
    });

    it("resends the cut the transcript recorded when the gateway has restarted", async () => {
      const chat = buildChat((i) => `call_${i}`);
      const trimmed = await trimFirstRun(chat, "restart");
      const recorded = rememberedTrimPosition("restart");
      expect(recorded).toBeDefined();

      // A new process remembers nothing: without the transcript's copy the
      // smaller history goes out whole.
      resetToolResultContextGuardStateForTest();
      expect(placeholderCount(await send(installNextRun("restart"), chat.slice(0, 31)))).toBe(0);

      resetToolResultContextGuardStateForTest();
      const next = await send(installNextRun("restart", { loadPersistedPosition: () => recorded }), chat.slice(0, 31));

      expect(placeholderCount(next)).toBe(trimmed);
    });

    it("prefers the cut this process holds over an older one the transcript recorded", async () => {
      const chat = buildChat((i) => `call_${i}`);
      const trimmed = await trimFirstRun(chat, "held");
      const stale = { cutKey: "id:call0", advancedAt: T0 };

      const next = await send(installNextRun("held", { loadPersistedPosition: () => stale }), chat.slice(0, 31));

      expect(placeholderCount(next)).toBe(trimmed);
    });
  });
});
