import { EventEmitter } from "node:events";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Context,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCompactionCacheCall, type CacheCallAgent } from "./compaction-cache-call.js";
import type { ResponseObject } from "./openai-ws-connection.js";
import {
  __testing as wsTesting,
  createOpenAIWebSocketStreamFn,
  OPENAI_WEBSOCKET_CACHE_CALL_TRANSPORT,
  releaseWsSession,
} from "./openai-ws-stream.js";

/**
 * The compaction call on a turn that runs on OpenAI's WebSocket transport
 * (private-repo/1p/plans/session-compaction-strategies/sections/01-every-provider.md#each-transport).
 *
 * That transport sends only what is new, chained to the previous response, so
 * a cut request sent on it would land on top of the conversation the server
 * holds. The call asks it for HTTP instead: a whole request with no link to a
 * previous response, sent without touching the chain the turn built. The chain
 * lives as long as the attempt does, and the attempt's teardown drops it before
 * the run stores the compaction, so the next attempt starts a chain of its own.
 */

const SESSION = "sess-ws-compaction-call";
const MODEL = {
  api: "openai-responses",
  provider: "openai",
  id: "ws-fixture",
  name: "WS fixture",
  contextWindow: 200_000,
  maxTokens: 4_096, // secret-scan-ok: model output limit
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const SUMMARY = "## Goal\n- list the files\n\n## Next steps\n- none";
const INSTRUCTION = "player-one-compaction-purpose:cache-call-v1\n\nSummarize.";

/** A WebSocket connection that records what is sent and answers when told to. */
class FakeConnection extends EventEmitter {
  readonly sent: Array<Record<string, unknown>> = [];
  previousResponseId: string | null = null;
  private handlers: Array<(event: unknown) => void> = [];
  private connected = false;

  async connect(): Promise<void> {
    this.connected = true;
  }
  isConnected(): boolean {
    return this.connected;
  }
  send(event: Record<string, unknown>): void {
    this.sent.push(event);
  }
  onMessage(handler: (event: unknown) => void): () => void {
    this.handlers.push(handler);
    return () => {
      this.handlers = this.handlers.filter((listener) => listener !== handler);
    };
  }
  close(): void {
    this.connected = false;
  }
  /** The server finishes the request in flight, as the real connection records it. */
  complete(response: ResponseObject): void {
    this.previousResponseId = response.id;
    for (const listener of this.handlers) {
      listener({ type: "response.completed", response });
    }
  }
}

function response(id: string, output: ResponseObject["output"]): ResponseObject {
  return {
    id,
    object: "response",
    created_at: Date.now(),
    status: "completed",
    model: MODEL.id,
    output,
    usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
  };
}

const user = (text: string) => ({ role: "user", content: text, timestamp: Date.now() }) as AgentMessage;
const toolCall = (id: string, promptTokens: number) =>
  ({
    role: "assistant",
    content: [{ type: "toolCall", id, name: "exec", arguments: { cmd: "ls" } }],
    stopReason: "toolUse",
    api: MODEL.api,
    provider: MODEL.provider,
    model: MODEL.id,
    usage: { input: promptTokens, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: promptTokens + 10 }, // secret-scan-ok: token count
    timestamp: Date.now(),
  }) as unknown as AgentMessage;
const toolResult = (id: string) =>
  ({
    role: "toolResult",
    toolCallId: id,
    toolName: "exec",
    content: [{ type: "text", text: "file.txt" }],
    isError: false,
    timestamp: Date.now(),
  }) as unknown as AgentMessage;

let connections: FakeConnection[] = [];
const httpCalls: Array<{ context: Context; options: SimpleStreamOptions | undefined }> = [];

beforeEach(() => {
  connections = [];
  httpCalls.length = 0;
  wsTesting.setDepsForTest({
    createManager: (() => {
      const connection = new FakeConnection();
      connections.push(connection);
      return connection;
    }) as never,
    streamSimple: vi.fn((_model: unknown, context: Context, options?: SimpleStreamOptions) => {
      httpCalls.push({ context: structuredClone(context), options });
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const message = {
          role: "assistant",
          content: [{ type: "text", text: SUMMARY }],
          stopReason: "stop",
          api: MODEL.api,
          provider: MODEL.provider,
          model: MODEL.id,
          usage: { input: 50, output: 30, cacheRead: 1_200, cacheWrite: 0, totalTokens: 1_280 }, // secret-scan-ok: token count
          timestamp: Date.now(),
        } as unknown as AssistantMessage;
        stream.push({ type: "done", reason: "stop", message });
        stream.end();
      });
      return stream;
    }) as never,
  });
});

afterEach(() => {
  releaseWsSession(SESSION);
  wsTesting.setDepsForTest();
});

type WsStream = ReturnType<typeof createOpenAIWebSocketStreamFn>;

/** One turn request over the WebSocket, answered by the server with `answer`. */
async function turnRequest(stream: WsStream, messages: AgentMessage[], answer: ResponseObject): Promise<void> {
  const events = await stream(MODEL as never, { systemPrompt: "SYSTEM", messages: messages as never, tools: [] }, {
    transport: "auto",
  } as never);
  await new Promise((resolve) => setImmediate(resolve));
  connections.at(-1)?.complete(answer);
  for await (const _ of events) {
    // drain
  }
}

/** The turn's chain: a tool call, then its result sent on the chain, answered by a second call. */
async function chainedTurn(stream: WsStream) {
  const ask = user("list the files");
  const first = toolCall("call_1", 1_000);
  const second = toolCall("call_2", 1_200);
  await turnRequest(stream, [ask], response("resp_1", [functionCall("call_1")]));
  await turnRequest(stream, [ask, first, toolResult("call_1")], response("resp_2", [functionCall("call_2")]));
  return { ask, first, second };
}

function functionCall(callId: string): ResponseObject["output"][number] {
  return { type: "function_call", id: `fc_${callId}`, call_id: callId, name: "exec", arguments: '{"cmd":"ls"}' };
}

function agentOn(stream: WsStream, messages: AgentMessage[]): CacheCallAgent {
  return {
    state: { systemPrompt: "SYSTEM", model: MODEL, thinkingLevel: "off", tools: [], messages },
    convertToLlm: (input: AgentMessage[]) => input,
    streamFunction: stream,
    transport: "auto",
    sessionId: SESSION,
  } as unknown as CacheCallAgent;
}

describe("the compaction call on a turn's OpenAI WebSocket stream", () => {
  it("goes out over HTTP as a whole request with no link to a previous response", async () => {
    const stream = createOpenAIWebSocketStreamFn("sk-test", SESSION);
    const { ask, first, second } = await chainedTurn(stream);
    const history = [ask, first, toolResult("call_1"), second];

    const result = await runCompactionCacheCall({
      agent: agentOn(stream, history),
      contextWindowTokens: MODEL.contextWindow, // secret-scan-ok -- token count
      instruction: INSTRUCTION,
      estimatedInstructionTokens: 100, // secret-scan-ok -- token count
      replyRoomTokens: 20_000, // secret-scan-ok -- token count
      cacheLifetime: "unknown",
      wholeRequestOptions: OPENAI_WEBSOCKET_CACHE_CALL_TRANSPORT.wholeRequestOptions,
      signal: new AbortController().signal,
    });

    expect(result).toMatchObject({ ok: true, summary: SUMMARY });
    expect(httpCalls).toHaveLength(1);
    const [call] = httpCalls;
    expect(call.options?.transport).toBe("sse");
    // The whole request the second reply answered, then the instruction: nothing to chain to.
    expect(call.context.messages.slice(0, -1)).toEqual(structuredClone(history.slice(0, 3)));
    expect(JSON.stringify(call.context.messages.at(-1))).toContain("player-one-compaction-purpose:cache-call-v1");
    // Nothing of the call went over the WebSocket, where a request is chained.
    expect(connections).toHaveLength(1);
    expect(connections[0].sent).toHaveLength(2);
  });

  it("leaves the turn's chain as it was, so the turn's next request still continues it", async () => {
    const stream = createOpenAIWebSocketStreamFn("sk-test", SESSION);
    const { ask, first, second } = await chainedTurn(stream);
    const history = [ask, first, toolResult("call_1"), second];
    await runCompactionCacheCall({
      agent: agentOn(stream, history),
      contextWindowTokens: MODEL.contextWindow, // secret-scan-ok -- token count
      instruction: INSTRUCTION,
      estimatedInstructionTokens: 100, // secret-scan-ok -- token count
      replyRoomTokens: 20_000, // secret-scan-ok -- token count
      cacheLifetime: "unknown",
      wholeRequestOptions: OPENAI_WEBSOCKET_CACHE_CALL_TRANSPORT.wholeRequestOptions,
      signal: new AbortController().signal,
    });

    await turnRequest(stream, [...history, toolResult("call_2")], response("resp_3", []));

    const [connection] = connections;
    expect(connection.sent).toHaveLength(3);
    expect(connection.sent[1]).toMatchObject({ previous_response_id: "resp_1" });
    // Only the new tool result, chained to the turn's own last response.
    expect(connection.sent[2]).toMatchObject({ previous_response_id: "resp_2" });
    expect(connection.sent[2].input).toEqual([expect.objectContaining({ type: "function_call_output" })]);
  });

  it("starts the next attempt on a chain of its own, with a whole request", async () => {
    const stream = createOpenAIWebSocketStreamFn("sk-test", SESSION);
    await chainedTurn(stream);
    // The attempt's teardown (run/attempt.ts) releases its session; the run stores the compaction after that.
    releaseWsSession(SESSION);

    const compacted = [user("summary of the conversation"), user("carry on")];
    await turnRequest(createOpenAIWebSocketStreamFn("sk-test", SESSION), compacted, response("resp_next", []));

    expect(connections).toHaveLength(2);
    const [request] = connections[1].sent;
    expect(request).not.toHaveProperty("previous_response_id");
    expect(request.input).toHaveLength(2);
  });

  it("never chains a whole request to a previous response", async () => {
    const stream = createOpenAIWebSocketStreamFn("sk-test", SESSION);
    const { ask, first } = await chainedTurn(stream);

    // On the live chain, a request whose new messages do not start with the reply the server holds goes out
    // whole: chained, the server would read the conversation twice.
    await turnRequest(stream, [ask, first, toolResult("call_1"), user("and the hidden ones")], response("resp_3", []));

    const request = connections[0].sent[2];
    expect(request).not.toHaveProperty("previous_response_id");
    expect(request.input).toHaveLength(4);
  });
});
