import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Context, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { curatedRowsForProvider } from "../catalog/curated-models.js";
import { createAnthropicVertexStreamFnForModel } from "./anthropic-vertex-stream.js";
import { runCompactionCacheCall, type CacheCallAgent } from "./compaction-cache-call.js";
import { streamSimple } from "./pi-api-registry.js";
import { createBedrockRequestShapeWrapper } from "./pi-embedded-runner/bedrock-request-shape.js";
import { applyExtraParamsToAgent } from "./pi-embedded-runner/extra-params.js";

// The real Vertex client asks Google for credentials as it is built, and a test
// machine has none. The payload is read before the client would send anything.
vi.mock("@anthropic-ai/vertex-sdk", () => ({
  AnthropicVertex: vi.fn(function FakeAnthropicVertex() {
    return { messages: { create: vi.fn() } };
  }),
}));

/**
 * Where the cache marks go on the compaction call for Claude on Bedrock and on
 * Vertex (private-repo/1p/plans/compaction-cache-reuse/sections/01-the-call.md#open).
 *
 * The call's instruction is its own and is gone from the next request, so a
 * mark on it caches nothing read again. Each request goes through the stack a
 * turn on that route goes through, down to pi-ai's real adapter, and the
 * payload is read just before it would leave: the call's must be the turn's
 * plus the instruction, with the marks where the turn had them and none on
 * the instruction.
 *
 * Who places them: on Bedrock the request-shape wrapper places the row's own
 * cache points (bedrock-request-shape.ts), in place of pi-ai's. On Vertex, as on
 * Anthropic's own API, pi-ai's Anthropic adapter places its marks and the native
 * cache-control wrapper (proxy-stream-wrappers.ts, installed by extra-params.ts)
 * gives each the row's own lifetime and moves the last one off a one-off message.
 */

const INSTRUCTION = "player-one-compaction-purpose:cache-call-v1\n\nSummarize the conversation.";

type Json = Record<string, unknown>;

/** Two turns by `model`, the second a tool call and its result, then the reply the call cuts before. */
function history(model: Model<Api>): AgentMessage[] {
  const by = { api: model.api, provider: model.provider, model: model.id, timestamp: Date.now() };
  const usage = (input: number) => ({ input, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: input + 10 }); // secret-scan-ok: token count
  return [
    { role: "user", content: "first question", timestamp: Date.now() },
    {
      role: "assistant",
      content: [{ type: "text", text: "first answer" }],
      stopReason: "stop",
      usage: usage(900),
      ...by,
    },
    { role: "user", content: "second question", timestamp: Date.now() },
    {
      role: "assistant",
      content: [{ type: "toolCall", id: "t1", name: "lookup", arguments: { q: "x" } }],
      stopReason: "toolUse",
      usage: usage(1_000),
      ...by,
    },
    {
      role: "toolResult",
      toolCallId: "t1",
      toolName: "lookup",
      content: [{ type: "text", text: "found" }],
      isError: false,
      timestamp: Date.now(),
    },
    {
      role: "assistant",
      content: [{ type: "text", text: "second answer" }],
      stopReason: "stop",
      usage: usage(1_100),
      ...by,
    },
  ] as unknown as AgentMessage[];
}

const TOOLS = [{ name: "lookup", description: "Look something up.", parameters: { type: "object", properties: {} } }];

/** The turn's request the last reply answered, and then the compaction call, through `streamFunction`. */
async function turnAndCall(model: Model<Api>, streamFunction: StreamFn, onPayload: (payload: unknown) => unknown) {
  const messages = history(model);
  const turnContext = { systemPrompt: "You are helpful.", messages: messages.slice(0, -1), tools: TOOLS } as Context;
  const turn = await streamFunction(model, turnContext, { reasoning: "high", onPayload } as Parameters<StreamFn>[2]);
  await turn.result();
  const agent = {
    state: { systemPrompt: "You are helpful.", model, thinkingLevel: "high", tools: TOOLS, messages },
    convertToLlm: (input: AgentMessage[]) => input,
    streamFunction,
    onPayload,
    transport: "auto",
  } as unknown as CacheCallAgent;
  await runCompactionCacheCall({
    agent,
    contextWindowTokens: model.contextWindow, // secret-scan-ok -- token count
    instruction: INSTRUCTION,
    estimatedInstructionTokens: 100, // secret-scan-ok -- token count
    replyRoomTokens: 20_000, // secret-scan-ok -- token count
    cacheLifetime: "unknown",
    signal: new AbortController().signal,
  });
}

describe("Claude on Bedrock: the compaction call's cache points", () => {
  const sent: Json[] = [];

  beforeEach(() => {
    sent.length = 0;
    vi.spyOn(BedrockRuntimeClient.prototype, "send").mockImplementation(async (command: unknown) => {
      sent.push(structuredClone((command as { input: Json }).input));
      async function* events() {
        yield { messageStart: { role: "assistant" } };
        yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "## Goal\n- done" } } };
        yield { contentBlockStop: { contentBlockIndex: 0 } };
        yield { messageStop: { stopReason: "end_turn" } };
        yield { metadata: { usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } } };
      }
      return { $metadata: { httpStatusCode: 200 }, stream: events() } as never;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("puts the last cache point on the turn's last user turn, before the instruction", async () => {
    const id = "global.anthropic.claude-opus-5-5";
    const row = curatedRowsForProvider("amazon-bedrock").find((candidate) => candidate.id === id);
    expect(row, id).toBeDefined();
    const model = {
      id,
      name: row!.name,
      api: "bedrock-converse-stream",
      provider: "amazon-bedrock",
      baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
      reasoning: row!.reasoning,
      input: ["text"],
      cost: row!.cost!,
      contextWindow: row!.contextWindow ?? 200_000,
      maxTokens: row!.maxTokens ?? 8_000, // secret-scan-ok: output-token limit
    } as Model<Api>;
    // The amazon-bedrock plugin's wrapper for a catalogue row (extensions/amazon-bedrock).
    await turnAndCall(model, createBedrockRequestShapeWrapper(streamSimple as StreamFn, "high"), () => undefined);

    expect(sent).toHaveLength(2);
    const [turn, call] = sent;
    const turnMessages = turn.messages as Json[];
    const callMessages = call.messages as Json[];
    expect(callMessages).toHaveLength(turnMessages.length + 1);
    expect(callMessages.slice(0, -1)).toEqual(turnMessages);
    expect(call.system).toEqual(turn.system);
    expect(call.toolConfig).toEqual(turn.toolConfig);
    // The instruction carries no point; the turn's last user turn keeps the one it had.
    expect(callMessages.at(-1)).toEqual({ role: "user", content: [{ text: INSTRUCTION }] });
    expect(callMessages.at(-2)?.content).toEqual([
      { toolResult: { toolUseId: "t1", content: [{ text: "found" }], status: "success" } },
      { cachePoint: { type: "default", ttl: "1h" } },
    ]);
  });
});

describe("Claude on Vertex: the compaction call's cache marks", () => {
  /** Every block of a payload that carries a mark, as where it sits and what it asks for. */
  function marks(payload: Json): Array<{ at: string; control: unknown }> {
    const found: Array<{ at: string; control: unknown }> = [];
    const visit = (at: string, blocks: unknown) => {
      if (!Array.isArray(blocks)) {
        return;
      }
      blocks.forEach((block, index) => {
        const control = (block as { cache_control?: unknown } | null)?.cache_control;
        if (control) {
          found.push({ at: `${at}[${index}]`, control });
        }
      });
    };
    visit("system", payload.system);
    visit("tools", payload.tools);
    (payload.messages as Json[]).forEach((message, index) => visit(`messages[${index}]`, message.content));
    return found;
  }

  it("gives every mark the row's hour, and puts the last on the turn's last user message, not the instruction", async () => {
    const row = curatedRowsForProvider("anthropic-vertex").find((candidate) => candidate.id === "claude-opus-5-5");
    expect(row).toBeDefined();
    const model = {
      id: row!.id,
      name: row!.name,
      api: "anthropic-messages",
      provider: "anthropic-vertex",
      baseUrl: "https://us-east5-aiplatform.googleapis.com",
      reasoning: row!.reasoning,
      input: ["text"],
      cost: row!.cost!,
      contextWindow: row!.contextWindow ?? 200_000,
      maxTokens: row!.maxTokens ?? 8_000, // secret-scan-ok: output-token limit
    } as Model<Api>;
    // The attempt's Vertex stack: its stream function, then the provider wrappers.
    const holder: { streamFn?: StreamFn } = {
      streamFn: createAnthropicVertexStreamFnForModel(model, { ANTHROPIC_VERTEX_PROJECT_ID: "fixture-project" }),
    };
    applyExtraParamsToAgent(holder, undefined, model.provider, model.id, undefined, "high");
    const sent: Json[] = [];
    // Read the payload as it would leave, then stop before anything is sent.
    const capture = (payload: unknown) => {
      sent.push(structuredClone(payload as Json));
      throw new Error("captured");
    };
    await turnAndCall(model, holder.streamFn!, capture);

    expect(sent).toHaveLength(2);
    const [turn, call] = sent;
    const turnMessages = turn.messages as Json[];
    const callMessages = call.messages as Json[];
    expect(callMessages).toHaveLength(turnMessages.length + 1);
    expect(callMessages.slice(0, -1)).toEqual(turnMessages);
    expect(call.system).toEqual(turn.system);
    expect(call.tools).toEqual(turn.tools);
    const lastTurnMessage = `messages[${turnMessages.length - 1}]`;
    expect(marks(call).map((mark) => mark.at)).toEqual(marks(turn).map((mark) => mark.at));
    expect(marks(call).at(-1)?.at.startsWith(lastTurnMessage)).toBe(true);
    // The row asks for an hour (params.cache_control), and every mark carries it, as on Anthropic's own API.
    expect(row!.params?.cache_control).toMatchObject({ ttl: "1h" });
    expect(marks(turn).length).toBeGreaterThanOrEqual(3);
    for (const payload of [turn, call]) {
      expect(new Set(marks(payload).map((mark) => JSON.stringify(mark.control)))).toEqual(
        new Set([JSON.stringify({ type: "ephemeral", ttl: "1h" })]),
      );
    }
  });
});
