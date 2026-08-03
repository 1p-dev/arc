import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it, vi } from "vitest";
import { castAgentMessage } from "../test-helpers/agent-message-fixtures.js";
import {
  CONTEXT_LIMIT_TRUNCATION_NOTICE,
  PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER,
  installToolResultContextGuard,
} from "./tool-result-context-guard.js";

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
  transformContext?: (
    messages: AgentMessage[],
    signal: AbortSignal,
  ) => AgentMessage[] | Promise<AgentMessage[]>,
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
  const transformed = await agent.transformContext?.(
    contextForNextCall,
    new AbortController().signal,
  );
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
    expect(sourceToolResultTexts.map((text) => text.length)).toEqual([
      95_000, 95_000, 95_000, 95_000,
    ]);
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
    const transformedMessages = transformed as AgentMessage[];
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
      makeUser("u".repeat(1_600)),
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
    const transformed = await agent.transformContext?.(
      contextForNextCall,
      new AbortController().signal,
    );

    expect(transformed).not.toBe(contextForNextCall);
    expect(allowProviderOverflowConfirmation).not.toHaveBeenCalled();
  });

  it("bounds tool results without preempting the provider call when other context dominates", async () => {
    const agent = makeGuardableAgent();

    installToolResultContextGuard({
      agent,
      contextWindowTokens: 1_000,
    });

    const contextForNextCall = [
      makeUser("u".repeat(3_700)),
      makeToolResult("call_old", "x".repeat(2_000)),
    ];

    const transformed = (await agent.transformContext?.(
      contextForNextCall,
      new AbortController().signal,
    )) as AgentMessage[];

    const toolResultText = getToolResultText(transformed[1]);
    expect(toolResultText).toBe(PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
    expect(getToolResultText(contextForNextCall[1])).toBe("x".repeat(2_000));
  });
});
