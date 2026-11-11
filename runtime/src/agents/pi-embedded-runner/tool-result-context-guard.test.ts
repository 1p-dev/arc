import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it, vi } from "vitest";
import { castAgentMessage } from "../test-helpers/agent-message-fixtures.js";
import { CONTEXT_LIMIT_TRUNCATION_NOTICE, installToolResultContextGuard } from "./tool-result-context-guard.js";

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

/** A message's text as the provider would get it: a string body, or its first text block. */
function sentText(msg: AgentMessage): string {
  const content = (msg as { content?: unknown }).content;
  return typeof content === "string" ? content : getToolResultText(msg);
}

async function send(
  contextWindowTokens: number,
  contextForNextCall: AgentMessage[],
  agent: { transformContext?: (messages: AgentMessage[], signal: AbortSignal) => unknown } = makeGuardableAgent(),
): Promise<AgentMessage[]> {
  installToolResultContextGuard({ agent, contextWindowTokens });
  const transformed = await agent.transformContext?.(contextForNextCall, new AbortController().signal);
  if (!Array.isArray(transformed)) {
    throw new Error("expected transformed provider context");
  }
  return transformed as AgentMessage[];
}

describe("installToolResultContextGuard", () => {
  /**
   * The guard used to swap old tool results for a placeholder once a request
   * passed 90% of the window, which threw away the provider's prefix cache and
   * left the agent without those results (#783, #82). Operator, 2026-11-11: it
   * replaces nothing to make a request fit. The request goes out whole and the
   * provider's refusal starts a compaction.
   */
  it.each([
    {
      name: "two results that each fit",
      window: 1_000,
      chat: () => [
        makeUser("u".repeat(2_000)),
        makeToolResult("a", "x".repeat(1_000)),
        makeToolResult("b", "y".repeat(1_000)),
      ],
    },
    {
      name: "several results under a long user turn",
      window: 1_000,
      chat: () => [
        makeUser("u".repeat(2_200)),
        makeToolResult("a", "a".repeat(800)),
        makeToolResult("b", "b".repeat(800)),
        makeToolResult("c", "c".repeat(800)),
      ],
    },
    {
      name: "other context that passes the window alone",
      window: 1_000,
      chat: () => [makeUser("u".repeat(4_200)), makeToolResult("a", "x".repeat(1_000))],
    },
    {
      name: "legacy role=tool string results",
      window: 1_000,
      chat: () => [
        makeUser("u".repeat(2_000)),
        makeLegacyToolResult("a", "x".repeat(1_000)),
        makeLegacyToolResult("b", "y".repeat(1_000)),
      ],
    },
    {
      name: "four results that together are four times a large window",
      window: 100_000,
      chat: () => [
        makeUser("stress"),
        ...[1, 2, 3, 4].map((n) => makeToolResult(`call_${n}`, String(n).repeat(95_000))),
      ],
    },
  ])("sends a request over the window whole: $name", async ({ window, chat }) => {
    const source = chat();

    const sent = await send(window, source);

    expect(sent.map(sentText)).toEqual(source.map(sentText));
    expect(sent.map(sentText).join("\n")).not.toContain(CONTEXT_LIMIT_TRUNCATION_NOTICE);
  });

  it("keeps every earlier result whole while a chat grows past the window call by call", async () => {
    const agent = makeGuardableAgent();
    installToolResultContextGuard({ agent, contextWindowTokens: 1_000 });
    const chat: AgentMessage[] = [makeUser("start")];

    for (let i = 0; i < 8; i++) {
      chat.push(makeToolResult(`call_${i}`, String(i).repeat(900)));
      const sent = (await agent.transformContext?.(chat, new AbortController().signal)) as AgentMessage[];
      expect(sent.map(sentText)).toEqual(chat.map(sentText));
    }
  });

  it("cuts a single tool result larger than the window allows and marks the cut", async () => {
    const source = [makeToolResult("call_big", "z".repeat(5_000))];

    const sent = await send(1_000, source);

    const text = sentText(sent[0]);
    expect(text.length).toBeLessThanOrEqual(1_024);
    expect(text.startsWith("z".repeat(900))).toBe(true);
    expect(text.endsWith(CONTEXT_LIMIT_TRUNCATION_NOTICE)).toBe(true);
    expect(sentText(source[0])).toBe("z".repeat(5_000));
  });

  it("cuts only the oversized result and leaves its neighbors whole", async () => {
    const source = [
      makeUser("u".repeat(3_000)),
      makeToolResult("small_before", "a".repeat(1_000)),
      makeToolResult("big", "z".repeat(5_000)),
      makeToolResult("small_after", "b".repeat(1_000)),
    ];

    const sent = await send(1_000, source);

    expect(sentText(sent[1])).toBe("a".repeat(1_000));
    expect(sentText(sent[2])).toContain(CONTEXT_LIMIT_TRUNCATION_NOTICE);
    expect(sentText(sent[3])).toBe("b".repeat(1_000));
  });

  it("cuts an oversized result to the same bytes on every call, so the cached prefix holds", async () => {
    const agent = makeGuardableAgent();
    installToolResultContextGuard({ agent, contextWindowTokens: 1_000 });
    const chat: AgentMessage[] = [makeToolResult("call_big", "line of output\n".repeat(400))];

    const first = (await agent.transformContext?.(chat, new AbortController().signal)) as AgentMessage[];
    chat.push(makeUser("next"), makeToolResult("call_later", "y".repeat(900)));
    const second = (await agent.transformContext?.(chat, new AbortController().signal)) as AgentMessage[];

    expect(sentText(first[0])).toContain(CONTEXT_LIMIT_TRUNCATION_NOTICE);
    expect(sentText(second[0])).toBe(sentText(first[0]));
  });

  it("cuts a legacy role=tool string result the same way", async () => {
    const source = [makeLegacyToolResult("call_big", "z".repeat(5_000))];

    const sent = await send(1_000, source);

    const content = (sent[0] as { content?: unknown }).content;
    expect(typeof content).toBe("string");
    expect(content).toContain(CONTEXT_LIMIT_TRUNCATION_NOTICE);
    expect((source[0] as { content?: unknown }).content).toBe("z".repeat(5_000));
  });

  it("does not count details, which are never sent, towards the cap", async () => {
    const source = [makeToolResultWithDetails("call_1", "x".repeat(900), "d".repeat(8_000))];

    const sent = await send(1_000, source);

    expect(sentText(sent[0])).toBe("x".repeat(900));
  });

  it("drops details from a cut result on the provider copy only", async () => {
    const source = [makeToolResultWithDetails("call_big", "x".repeat(5_000), "d".repeat(8_000))];
    const sourceDetails = (source[0] as { details?: unknown }).details;

    const sent = await send(1_000, source);

    expect(sentText(sent[0])).toContain(CONTEXT_LIMIT_TRUNCATION_NOTICE);
    expect((sent[0] as { details?: unknown }).details).toBeUndefined();
    expect((source[0] as { details?: unknown }).details).toBe(sourceDetails);
  });

  it("wraps an existing transformContext and caps what it returns", async () => {
    const agent = makeGuardableAgent((messages) => [...messages, makeToolResult("added", "q".repeat(5_000))]);
    const source = [makeUser("hello")];

    const sent = await send(1_000, source, agent);

    expect(sent).toHaveLength(2);
    expect(sentText(sent[1])).toContain(CONTEXT_LIMIT_TRUNCATION_NOTICE);
    expect(source).toHaveLength(1);
  });

  it("restores the original transformContext when removed", async () => {
    const original = (messages: AgentMessage[]) => messages;
    const agent = makeGuardableAgent(original);

    const remove = installToolResultContextGuard({ agent, contextWindowTokens: 1_000 });
    expect(agent.transformContext).not.toBe(original);
    remove();

    expect(agent.transformContext).toBe(original);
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

  it("reports the size of the whole request, with nothing taken out of it", async () => {
    const agent = makeGuardableAgent();
    const onContextEstimate = vi.fn();
    installToolResultContextGuard({ agent, contextWindowTokens: 1_000, onContextEstimate });

    await agent.transformContext?.(
      [makeUser("u".repeat(2_000)), makeToolResult("a", "x".repeat(1_000)), makeToolResult("b", "y".repeat(1_000))],
      new AbortController().signal,
    );

    expect(onContextEstimate.mock.calls[0]?.[0]?.estimatedContextChars).toBe(4_000);
  });

  it("does not preempt an ordinary provider call when the context passes the window", async () => {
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
});
