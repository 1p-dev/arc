/**
 * The chat `final` event tells whoever listens that a reply finished
 * (`onChatReplyFinal`), which is where the phone notifications start.
 *
 * Driven through the real agent-event handler with a chat-linked run, the shape
 * every browser and phone chat has. What is pinned: the listener hears a reply
 * that has text and nothing else, it hears it after the reply went out, and it
 * can neither delay nor break the reply.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../config/config.js";
import { registerAgentRunContext, resetAgentRunContextForTest } from "../infra/agent-events.js";

// Resolves, because the handler defers durability with `.catch()` on whatever this returns.
const persistGatewaySessionLifecycleEvent = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("./auto-title/titler.js", () => ({ scheduleAutoTitle: vi.fn() }));

vi.mock("./session-lifecycle-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-lifecycle-state.js")>()),
  persistGatewaySessionLifecycleEvent,
}));

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: vi.fn(() => ({})),
}));

vi.mock("./session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-utils.js")>()),
  loadSessionEntry: () => ({ entry: undefined }),
}));

import {
  type AgentEventHandlerOptions,
  createAgentEventHandler,
  createChatRunState,
  createSessionEventSubscriberRegistry,
  createSessionMessageSubscriberRegistry,
  createToolEventRecipientRegistry,
} from "./server-chat.js";

const CHAT_KEY = "agent:main:aa:0d1f2e3a";
const RUNNER_RUN_ID = "runner-77";
const CLIENT_RUN_ID = "client-11";

type ReplyFinal = Parameters<NonNullable<AgentEventHandlerOptions["onChatReplyFinal"]>>[0];

function build(onChatReplyFinal: (reply: ReplyFinal) => void) {
  const broadcast = vi.fn();
  const chatRunState = createChatRunState();
  const handler = createAgentEventHandler({
    broadcast,
    broadcastToConnIds: vi.fn(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map<string, number>(),
    chatRunState,
    resolveSessionKeyForRun: () => undefined,
    clearAgentRunContext: vi.fn(),
    toolEventRecipients: createToolEventRecipientRegistry(),
    sessionEventSubscribers: createSessionEventSubscriberRegistry(),
    onChatReplyFinal,
  });
  chatRunState.registry.add(RUNNER_RUN_ID, { sessionKey: CHAT_KEY, clientRunId: CLIENT_RUN_ID });
  return { handler, broadcast, chatRunState };
}

function event(stream: "lifecycle" | "assistant", seq: number, data: Record<string, unknown>) {
  return { runId: RUNNER_RUN_ID, seq, stream, ts: Date.now(), sessionKey: CHAT_KEY, data };
}

function finalFrames(broadcast: ReturnType<typeof vi.fn>): Array<{ state?: string; message?: unknown }> {
  return broadcast.mock.calls
    .filter(([name]) => name === "chat")
    .map(([, payload]) => payload as { state?: string; message?: unknown })
    .filter((payload) => payload.state === "final");
}

describe("agent-event handler: a finished reply is announced to its listener", () => {
  beforeEach(() => {
    vi.mocked(loadConfig).mockReturnValue({});
    resetAgentRunContextForTest();
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    vi.restoreAllMocks();
  });

  it("hears the chat, the client's run and the reply's text, after the final frame went out", () => {
    const order: string[] = [];
    const heard: ReplyFinal[] = [];
    const { handler, broadcast } = build((reply) => {
      order.push("listener");
      heard.push(reply);
    });
    broadcast.mockImplementation((name: string, payload: { state?: string }) => {
      if (name === "chat" && payload.state === "final") {
        order.push("final");
      }
    });

    handler(event("lifecycle", 1, { phase: "start" }));
    handler(event("assistant", 2, { text: "Here is the export." }));
    handler(event("lifecycle", 3, { phase: "end" }));

    expect(heard).toEqual([
      { sessionKey: CHAT_KEY, runId: CLIENT_RUN_ID, text: "Here is the export.", aborted: false },
    ]);
    expect(order).toEqual(["final", "listener"]);
  });

  it("hears nothing for a run that ended without a word", () => {
    const listener = vi.fn();
    const { handler, broadcast } = build(listener);
    handler(event("lifecycle", 1, { phase: "start" }));
    handler(event("lifecycle", 2, { phase: "end" }));
    expect(finalFrames(broadcast)).toHaveLength(1);
    expect(listener).not.toHaveBeenCalled();
  });

  it("hears nothing for a run the person stopped", () => {
    const listener = vi.fn();
    const { handler, chatRunState } = build(listener);
    handler(event("lifecycle", 1, { phase: "start" }));
    handler(event("assistant", 2, { text: "Here is the exp" }));
    // What chat.abort does before the run's end arrives.
    chatRunState.abortedRuns.set(CLIENT_RUN_ID, Date.now());
    handler(event("lifecycle", 3, { phase: "end", aborted: true, stopReason: "aborted" }));
    expect(listener).not.toHaveBeenCalled();
  });

  it("says so when a run that was cut by something else still sends its final", () => {
    const heard: ReplyFinal[] = [];
    const { handler } = build((reply) => heard.push(reply));
    handler(event("lifecycle", 1, { phase: "start" }));
    handler(event("assistant", 2, { text: "Here is the exp" }));
    // No chat.abort: the run's own end frame is the only thing that says it was cut.
    handler(event("lifecycle", 3, { phase: "end", aborted: true, stopReason: "aborted" }));
    expect(heard).toEqual([{ sessionKey: CHAT_KEY, runId: CLIENT_RUN_ID, text: "Here is the exp", aborted: true }]);
  });

  it("hears nothing for a run that failed", () => {
    const listener = vi.fn();
    const { handler } = build(listener);
    handler(event("lifecycle", 1, { phase: "start" }));
    handler(event("assistant", 2, { text: "Here is" }));
    handler(event("lifecycle", 3, { phase: "error", error: "provider unavailable" }));
    expect(listener).not.toHaveBeenCalled();
  });

  it("a listener that throws does not cost the reply its final frame, or the handler its next run", () => {
    const { handler, broadcast } = build(() => {
      throw new Error("the notifier fell over");
    });
    handler(event("lifecycle", 1, { phase: "start" }));
    handler(event("assistant", 2, { text: "Here is the export." }));
    expect(() => handler(event("lifecycle", 3, { phase: "end" }))).not.toThrow();
    expect(finalFrames(broadcast)).toHaveLength(1);
    expect(finalFrames(broadcast)[0]?.message).toBeDefined();
  });

  it("hears nothing and emits no final message when a truncated NO_RE silent fragment is stranded in the buffer", () => {
    const listener = vi.fn();
    const { handler, broadcast } = build(listener);

    handler(event("lifecycle", 1, { phase: "start" }));
    handler(event("assistant", 2, { text: "NO_RE", delta: "NO_RE" }));
    handler(event("lifecycle", 3, { phase: "end" }));

    expect(finalFrames(broadcast)).toHaveLength(1);
    expect(finalFrames(broadcast)[0]?.message).toBeUndefined();
    expect(listener).not.toHaveBeenCalled();
  });

  it("forwards the live chat-UI initiatorConnId from the run context to onChatReplyFinal", () => {
    const heard: ReplyFinal[] = [];
    const { handler } = build((reply) => heard.push(reply));
    registerAgentRunContext(RUNNER_RUN_ID, {
      sessionKey: CHAT_KEY,
      initiatorConnId: "conn-ui-42",
    });

    handler(event("lifecycle", 1, { phase: "start" }));
    handler(event("assistant", 2, { text: "All set." }));
    handler(event("lifecycle", 3, { phase: "end" }));

    expect(heard).toEqual([
      {
        sessionKey: CHAT_KEY,
        runId: CLIENT_RUN_ID,
        text: "All set.",
        aborted: false,
        initiatorConnId: "conn-ui-42",
      },
    ]);
  });

  it("matches session message subscribers case-insensitively on sessionKey", () => {
    const registry = createSessionMessageSubscriberRegistry();
    registry.subscribe("conn-1", "agent:main:aa:0d1f2e3a");
    expect(registry.get("agent:main:AA:0D1F2E3A")).toEqual(new Set(["conn-1"]));
    registry.unsubscribe("conn-1", "agent:main:AA:0D1F2E3A");
    expect(registry.get("agent:main:aa:0d1f2e3a")).toEqual(new Set());
  });
});
