import type { PromptRequest } from "@agentclientprotocol/sdk";
import { describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "../gateway/client.js";
import type { EventFrame } from "../gateway/protocol/index.js";
import { createInMemorySessionStore } from "./session.js";
import { AcpGatewayAgent } from "./translator.js";
import { createAcpConnection, createAcpGateway } from "./translator.test-helpers.js";

// A bridge session with no `--session` holds a bare key; the gateway files the
// chat under its canonical form and says so in the chat.send answer (#771).
const SESSION_ID = "session-1";
const BARE_KEY = "acp-bridge:0b0e7f4c-5d1e-4a4e-9c55-0d3b8c6a2f10";
const CANONICAL_KEY = `agent:main:${BARE_KEY}`;

type Answer = (payload: Record<string, unknown>) => void;

function createHarness() {
  const sends: Array<{ params: Record<string, unknown>; answer: Answer }> = [];
  const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === "chat.send") {
      return await new Promise<Record<string, unknown>>((resolve) => {
        sends.push({ params: params ?? {}, answer: resolve });
      });
    }
    if (method === "sessions.list") {
      return { sessions: [] };
    }
    return {};
  });
  const sessionStore = createInMemorySessionStore();
  sessionStore.createSession({ sessionId: SESSION_ID, sessionKey: BARE_KEY, cwd: "/tmp" });
  const connection = createAcpConnection();
  const agent = new AcpGatewayAgent(connection, createAcpGateway(request as unknown as GatewayClient["request"]), {
    sessionStore,
  });
  const prompt = (text: string) =>
    agent.prompt({ sessionId: SESSION_ID, prompt: [{ type: "text", text }], _meta: {} } as unknown as PromptRequest);
  return { agent, connection, request, sends, prompt };
}

function chatEvent(payload: Record<string, unknown>): EventFrame {
  return { type: "event", event: "chat", payload } as EventFrame;
}

function finalFrame(runId: string, sessionKey: string, text?: string): EventFrame {
  return chatEvent({
    runId,
    sessionKey,
    seq: 1,
    state: "final",
    ...(text ? { message: { role: "assistant", content: [{ type: "text", text }] } } : {}),
  });
}

/** The prompt's outcome if it has settled, else "still pending". */
async function settledOrPending<T>(promise: Promise<T>): Promise<T | "still pending"> {
  await new Promise((resolve) => setImmediate(resolve));
  return await Promise.race([promise, Promise.resolve("still pending" as const)]);
}

describe("acp bridge session key: the chat.send answer names it (#771)", () => {
  it("a run's frame handled before the chat.send answer is matched once the answer names the key", async () => {
    const { agent, connection, sends, prompt } = createHarness();
    const prompted = prompt("Reply with the single word: pong.");
    await vi.waitFor(() => expect(sends).toHaveLength(1));
    const runId = String(sends[0].params.idempotencyKey);
    expect(sends[0].params.sessionKey).toBe(BARE_KEY);

    // `GatewayClient` hands a frame over at once and settles an answer a
    // microtask later, so a run's first frames can come first.
    const handled = agent.handleGatewayEvent(finalFrame(runId, CANONICAL_KEY, "pong"));
    sends[0].answer({ runId, status: "started", sessionKey: CANONICAL_KEY });
    await handled;

    await expect(settledOrPending(prompted)).resolves.toEqual({ stopReason: "end_turn" });
    expect(connection.__sessionUpdateMock).toHaveBeenCalledWith({
      sessionId: SESSION_ID,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "pong" } },
    });
  });

  it("a frame of another run on the same chat neither waits nor settles the prompt", async () => {
    const { agent, sends, prompt } = createHarness();
    const prompted = prompt("hello");
    await vi.waitFor(() => expect(sends).toHaveLength(1));

    // The answer never comes; a frame that is not this bridge's run must not
    // wait for it, and must not be taken for this prompt's end.
    await agent.handleGatewayEvent(finalFrame("someone-elses-run", CANONICAL_KEY, "not yours"));
    await expect(settledOrPending(prompted)).resolves.toBe("still pending");
  });

  it("after the answer, a frame chat.send sends itself under the key it was given still settles the prompt", async () => {
    const { agent, sends, prompt } = createHarness();
    const prompted = prompt("/status");
    await vi.waitFor(() => expect(sends).toHaveLength(1));
    const runId = String(sends[0].params.idempotencyKey);
    sends[0].answer({ runId, status: "started", sessionKey: CANONICAL_KEY });
    await new Promise((resolve) => setImmediate(resolve));

    // A reply with no agent run is finalised by chat.send itself, which names
    // the key in the request, not the canonical one.
    await agent.handleGatewayEvent(finalFrame(runId, BARE_KEY, "status text"));
    await expect(settledOrPending(prompted)).resolves.toEqual({ stopReason: "end_turn" });
  });

  it("stops a run under the key it was started with, and sends the next prompt under the answered key", async () => {
    const { agent, request, sends, prompt } = createHarness();
    const first = prompt("take your time");
    await vi.waitFor(() => expect(sends).toHaveLength(1));
    const runId = String(sends[0].params.idempotencyKey);
    sends[0].answer({ runId, status: "started", sessionKey: CANONICAL_KEY });
    await new Promise((resolve) => setImmediate(resolve));

    // The gateway compares chat.abort's key with the one chat.send was given.
    await agent.cancel({ sessionId: SESSION_ID });
    await expect(first).resolves.toEqual({ stopReason: "cancelled" });
    expect(request).toHaveBeenCalledWith("chat.abort", { sessionKey: BARE_KEY, runId });

    const second = prompt("again");
    second.catch(() => {});
    await vi.waitFor(() => expect(sends).toHaveLength(2));
    expect(sends[1].params.sessionKey).toBe(CANONICAL_KEY);
  });
});
