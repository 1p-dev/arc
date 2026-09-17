import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../config/config.js";
import { resetAgentRunContextForTest } from "../infra/agent-events.js";
import { resolveSentryVisibility } from "../infra/sentry-visibility.js";
import { resetAllLanes } from "../process/command-queue.js";

const persistGatewaySessionLifecycleEventMock = vi.fn();
const noteGatewayInterruptedRunMock = vi.hoisted(() => vi.fn());
const markRunEndedMock = vi.hoisted(() => vi.fn());

const autoContinuation = vi.hoisted(() => ({
  peek: vi.fn<(sessionKey: string) => unknown>(() => null),
  clear: vi.fn<(sessionKey: string, continuationId: string) => void>(),
}));

vi.mock("../agents/announce-suppression/auto-bump.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/announce-suppression/auto-bump.js")>()),
  peekAutoContinuationPending: autoContinuation.peek,
  clearAutoContinuationPending: autoContinuation.clear,
}));

vi.mock("./active-runs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./active-runs.js")>()),
  noteGatewayInterruptedRun: noteGatewayInterruptedRunMock,
  markRunEnded: markRunEndedMock,
}));

vi.mock("./session-lifecycle-state.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session-lifecycle-state.js")>();
  return {
    ...actual,
    persistGatewaySessionLifecycleEvent: (...args: unknown[]) => persistGatewaySessionLifecycleEventMock(...args),
  };
});

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: vi.fn(() => ({})),
}));

vi.mock("../infra/sentry-visibility.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/sentry-visibility.js")>()),
  resolveSentryVisibility: vi.fn(() => ({
    showOk: false,
    showAlerts: true,
    useIndicator: true,
  })),
}));

import { AGENT_TEXT_WINDOW_MS } from "./agent-text-coalescer.js";
import {
  createAgentEventHandler,
  createChatRunState,
  createSessionEventSubscriberRegistry,
  createToolEventRecipientRegistry,
} from "./server-chat.js";

const SESSION_KEY = "session-1";

type AgentFrame = {
  runId?: string;
  stream?: string;
  seq?: number;
  sessionKey?: string;
  data?: Record<string, unknown>;
};

/** A frame field as text for an order assertion; anything that is not a string reads as empty. */
const asText = (value: unknown): string => (typeof value === "string" ? value : "");

describe("agent text coalescing at the delivery boundary", () => {
  beforeEach(() => {
    // Only the timer the coalescer arms is faked: setImmediate carries the
    // deferred lifecycle durability and must stay real.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    resetAllLanes();
    noteGatewayInterruptedRunMock.mockClear();
    markRunEndedMock.mockClear();
    autoContinuation.peek.mockReset().mockReturnValue(null);
    autoContinuation.clear.mockReset();
    vi.mocked(loadConfig).mockReturnValue({});
    vi.mocked(resolveSentryVisibility).mockReturnValue({
      showOk: false,
      showAlerts: true,
      useIndicator: true,
    });
    persistGatewaySessionLifecycleEventMock.mockReset().mockResolvedValue(undefined);
    resetAgentRunContextForTest();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await new Promise<void>((resolve) => setImmediate(resolve));
    resetAgentRunContextForTest();
  });

  function createHarness() {
    // Every frame that leaves the handler, in the order it left, whichever
    // fan-out carried it. Order per run is the thing under test.
    const wire: { via: "broadcast" | "connIds"; event: string; payload: AgentFrame }[] = [];
    const broadcast = vi.fn((event: string, payload: unknown) => {
      wire.push({ via: "broadcast", event, payload: payload as AgentFrame });
    });
    const broadcastToConnIds = vi.fn((event: string, payload: unknown) => {
      wire.push({ via: "connIds", event, payload: payload as AgentFrame });
    });
    const nodeSendToSession = vi.fn();
    const agentRunSeq = new Map<string, number>();
    const chatRunState = createChatRunState();
    const toolEventRecipients = createToolEventRecipientRegistry();
    const sessionEventSubscribers = createSessionEventSubscriberRegistry();
    const clearAgentRunContext = vi.fn();

    const handler = createAgentEventHandler({
      broadcast,
      broadcastToConnIds,
      nodeSendToSession,
      agentRunSeq,
      chatRunState,
      resolveSessionKeyForRun: () => SESSION_KEY,
      clearAgentRunContext,
      toolEventRecipients,
      sessionEventSubscribers,
    });

    const agentFrames = (): AgentFrame[] =>
      broadcast.mock.calls.filter(([event]) => event === "agent").map(([, payload]) => payload as AgentFrame);
    const nodeAgentFrames = (): AgentFrame[] =>
      nodeSendToSession.mock.calls
        .filter(([, event]) => event === "agent")
        .map(([, , payload]) => payload as AgentFrame);

    return {
      broadcast,
      nodeSendToSession,
      chatRunState,
      toolEventRecipients,
      handler,
      wire,
      agentFrames,
      nodeAgentFrames,
    };
  }

  function emitText(
    harness: ReturnType<typeof createHarness>,
    params: { runId?: string; seq: number; text: string; delta: string; stream?: string },
  ) {
    harness.handler({
      runId: params.runId ?? "run-1",
      seq: params.seq,
      stream: (params.stream ?? "assistant") as "assistant",
      ts: params.seq * 10,
      data: { text: params.text, delta: params.delta },
    });
  }

  function emitLifecycle(
    harness: ReturnType<typeof createHarness>,
    params: { runId?: string; seq: number; phase: string; data?: Record<string, unknown> },
  ) {
    harness.handler({
      runId: params.runId ?? "run-1",
      seq: params.seq,
      stream: "lifecycle",
      ts: params.seq * 10,
      data: { phase: params.phase, ...params.data },
    });
  }

  it("broadcasts the first assistant event of a quiet run at once", () => {
    const harness = createHarness();
    emitText(harness, { seq: 1, text: "Hel", delta: "Hel" });
    const frames = harness.agentFrames();
    expect(frames).toHaveLength(1);
    expect(frames[0]?.data?.text).toBe("Hel");
  });

  it("collapses the events inside one window into a single trailing broadcast", () => {
    const harness = createHarness();
    emitText(harness, { seq: 1, text: "a", delta: "a" });
    emitText(harness, { seq: 2, text: "ab", delta: "b" });
    emitText(harness, { seq: 3, text: "abc", delta: "c" });
    emitText(harness, { seq: 4, text: "abcd", delta: "d" });
    expect(harness.agentFrames()).toHaveLength(1);

    vi.advanceTimersByTime(AGENT_TEXT_WINDOW_MS);
    const frames = harness.agentFrames();
    expect(frames).toHaveLength(2);
    expect(frames[1]?.data?.text).toBe("abcd");
    expect(frames[1]?.data?.delta).toBe("bcd");
    expect(frames[1]?.seq).toBe(4);
  });

  it("coalesces the thinking stream on the same window", () => {
    const harness = createHarness();
    emitText(harness, { seq: 1, text: "Think", delta: "Think", stream: "thinking" });
    emitText(harness, { seq: 2, text: "Thinki", delta: "i", stream: "thinking" });
    emitText(harness, { seq: 3, text: "Thinking", delta: "ng", stream: "thinking" });
    expect(harness.agentFrames()).toHaveLength(1);

    vi.advanceTimersByTime(AGENT_TEXT_WINDOW_MS);
    const frames = harness.agentFrames();
    expect(frames).toHaveLength(2);
    expect(frames[1]?.stream).toBe("thinking");
    expect(frames[1]?.data?.text).toBe("Thinking");
  });

  it("flushes the held text before a tool event of the same run", () => {
    const harness = createHarness();
    // Tool frames go to the connections that asked for them, not the global
    // broadcast, so the run needs a recipient for the ordering to be visible.
    harness.toolEventRecipients.add("run-1", "conn-1");
    emitText(harness, { seq: 1, text: "Let me look", delta: "Let me look" });
    emitText(harness, { seq: 2, text: "Let me look it", delta: " it" });
    emitText(harness, { seq: 3, text: "Let me look it up.", delta: " up." });
    harness.handler({
      runId: "run-1",
      seq: 4,
      stream: "tool",
      ts: 40,
      data: { phase: "start", name: "read", toolCallId: "call-1" },
    });

    const agentWire = harness.wire.filter((frame) => frame.event === "agent");
    expect(agentWire.map((frame) => `${frame.via}:${frame.payload.stream}`)).toEqual([
      "broadcast:assistant",
      "broadcast:assistant",
      "connIds:tool",
    ]);
    expect(agentWire[1]?.payload.data?.text).toBe("Let me look it up.");
  });

  it("flushes the held text before a tool event of a chat-linked run, whose frames carry the client run id", () => {
    const harness = createHarness();
    // What a real chat.send looks like: the runner's run id is not the id the
    // client sees. Frames go out under the client id; the runner emits under its own.
    harness.chatRunState.registry.add("run-1", { sessionKey: SESSION_KEY, clientRunId: "client-1" });
    harness.toolEventRecipients.add("run-1", "conn-1");
    emitText(harness, { seq: 1, text: "Let me look", delta: "Let me look" });
    emitText(harness, { seq: 2, text: "Let me look it", delta: " it" });
    emitText(harness, { seq: 3, text: "Let me look it up.", delta: " up." });
    harness.handler({
      runId: "run-1",
      seq: 4,
      stream: "tool",
      ts: 40,
      data: { phase: "start", name: "read", toolCallId: "call-1" },
    });

    const agentWire = harness.wire.filter((frame) => frame.event === "agent");
    expect(agentWire.map((frame) => `${frame.via}:${frame.payload.stream}`)).toEqual([
      "broadcast:assistant",
      "broadcast:assistant",
      "connIds:tool",
    ]);
    expect(agentWire[1]?.payload.data?.text).toBe("Let me look it up.");
  });

  it("sends the whole reply text before the thinking that follows it, and both before the tool card", () => {
    const harness = createHarness();
    harness.chatRunState.registry.add("run-1", { sessionKey: SESSION_KEY, clientRunId: "client-1" });
    harness.toolEventRecipients.add("run-1", "conn-1");
    emitText(harness, { seq: 1, text: "Hello", delta: "Hello" });
    emitText(harness, { seq: 2, text: "Hello world.", delta: " world." });
    emitText(harness, { seq: 3, text: "Let me check", delta: "Let me check", stream: "thinking" });
    emitText(harness, { seq: 4, text: "Let me check the file", delta: " the file", stream: "thinking" });
    harness.handler({
      runId: "run-1",
      seq: 5,
      stream: "tool",
      ts: 50,
      data: { phase: "start", name: "read", toolCallId: "call-1" },
    });

    const agentWire = harness.wire.filter((frame) => frame.event === "agent");
    expect(agentWire.map((frame) => `${asText(frame.payload.stream)}:${asText(frame.payload.data?.text)}`)).toEqual([
      "assistant:Hello",
      "assistant:Hello world.",
      "thinking:Let me check",
      "thinking:Let me check the file",
      "tool:",
    ]);
    // No thinking frame carries reply text in its delta, and the reverse.
    expect(agentWire[2]?.payload.data?.delta).toBe("Let me check");
    expect(agentWire[3]?.payload.data?.delta).toBe(" the file");
    // Every frame of the run leaves under the id the client knows.
    expect(new Set(agentWire.map((frame) => frame.payload.runId))).toEqual(new Set(["client-1"]));
  });

  it("flushes the held text before each lifecycle phase", () => {
    const harness = createHarness();
    emitText(harness, { seq: 1, text: "a", delta: "a" });
    emitText(harness, { seq: 2, text: "ab", delta: "b" });
    emitLifecycle(harness, { seq: 3, phase: "fallback" });
    emitText(harness, { seq: 4, text: "abc", delta: "c" });
    emitText(harness, { seq: 5, text: "abcd", delta: "d" });
    emitLifecycle(harness, { seq: 6, phase: "attempt_error" });
    emitText(harness, { seq: 7, text: "abcde", delta: "e" });
    emitText(harness, { seq: 8, text: "abcdef", delta: "f" });
    emitLifecycle(harness, { seq: 9, phase: "end" });

    const frames = harness.agentFrames();
    expect(frames.map((frame) => `${asText(frame.stream)}:${asText(frame.data?.phase ?? frame.data?.text)}`)).toEqual([
      "assistant:a",
      "assistant:ab",
      "lifecycle:fallback",
      "assistant:abc",
      "assistant:abcd",
      "lifecycle:attempt_error",
      "assistant:abcde",
      "assistant:abcdef",
      "lifecycle:end",
    ]);
  });

  it("flushes the held text before the seq-gap error frame", () => {
    const harness = createHarness();
    emitText(harness, { seq: 1, text: "a", delta: "a" });
    emitText(harness, { seq: 2, text: "ab", delta: "b" });
    harness.handler({
      runId: "run-1",
      seq: 9,
      stream: "compaction",
      ts: 90,
      data: { phase: "start" },
    });

    const frames = harness.agentFrames();
    expect(frames.map((frame) => frame.stream)).toEqual(["assistant", "assistant", "error", "compaction"]);
    expect(frames[1]?.data?.text).toBe("ab");
    expect(frames[2]?.data?.reason).toBe("seq gap");
  });

  it("flushes the held text of an aborted run at its terminal frame", () => {
    const harness = createHarness();
    harness.chatRunState.abortedRuns.set("run-1", Date.now());
    emitText(harness, { seq: 1, text: "a", delta: "a" });
    emitText(harness, { seq: 2, text: "ab", delta: "b" });
    emitLifecycle(harness, { seq: 3, phase: "end", data: { aborted: true } });

    const frames = harness.agentFrames();
    expect(frames.map((frame) => frame.stream)).toEqual(["assistant", "assistant", "lifecycle"]);
    expect(frames[1]?.data?.text).toBe("ab");
  });

  it("coalesces two runs independently", () => {
    const harness = createHarness();
    emitText(harness, { runId: "run-1", seq: 1, text: "a", delta: "a" });
    emitText(harness, { runId: "run-2", seq: 1, text: "x", delta: "x" });
    emitText(harness, { runId: "run-1", seq: 2, text: "ab", delta: "b" });
    emitText(harness, { runId: "run-2", seq: 2, text: "xy", delta: "y" });
    emitLifecycle(harness, { runId: "run-1", seq: 3, phase: "end" });

    const frames = harness.agentFrames();
    expect(frames.map((frame) => `${asText(frame.runId)}:${asText(frame.data?.phase ?? frame.data?.text)}`)).toEqual([
      "run-1:a",
      "run-2:x",
      "run-1:ab",
      "run-1:end",
    ]);

    vi.advanceTimersByTime(AGENT_TEXT_WINDOW_MS);
    expect(harness.agentFrames().at(-1)).toMatchObject({ runId: "run-2", data: { text: "xy" } });
  });

  it("keeps no coalescer state for a run that ended", () => {
    const harness = createHarness();
    emitText(harness, { seq: 1, text: "a", delta: "a" });
    emitText(harness, { seq: 2, text: "ab", delta: "b" });
    emitLifecycle(harness, { seq: 3, phase: "end" });
    const afterEnd = harness.agentFrames().length;

    vi.advanceTimersByTime(AGENT_TEXT_WINDOW_MS * 4);
    expect(harness.agentFrames()).toHaveLength(afterEnd);

    // The run is forgotten, so a later event on the same id is a leading edge
    // again rather than something held behind a window that no longer exists.
    emitText(harness, { seq: 4, text: "abc", delta: "c" });
    expect(harness.agentFrames()).toHaveLength(afterEnd + 1);
  });

  it("leaves nothing pending for a run that never ends", () => {
    const harness = createHarness();
    emitText(harness, { seq: 1, text: "a", delta: "a" });
    emitText(harness, { seq: 2, text: "ab", delta: "b" });
    vi.advanceTimersByTime(AGENT_TEXT_WINDOW_MS);
    expect(harness.agentFrames()).toHaveLength(2);

    vi.advanceTimersByTime(AGENT_TEXT_WINDOW_MS * 20);
    expect(harness.agentFrames()).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("feeds node subscribers the same coalesced frames as sockets", () => {
    const harness = createHarness();
    emitText(harness, { seq: 1, text: "a", delta: "a" });
    emitText(harness, { seq: 2, text: "ab", delta: "b" });
    emitText(harness, { seq: 3, text: "abc", delta: "c" });
    vi.advanceTimersByTime(AGENT_TEXT_WINDOW_MS);

    const sockets = harness.agentFrames();
    const nodes = harness.nodeAgentFrames();
    expect(nodes).toHaveLength(sockets.length);
    expect(nodes.map((frame) => frame.data?.text)).toEqual(sockets.map((frame) => frame.data?.text));
    expect(nodes[1]?.data?.delta).toBe("bc");
  });

  it("keeps every event on the in-process chat delta path", () => {
    const harness = createHarness();
    harness.chatRunState.registry.add("run-1", { sessionKey: SESSION_KEY, clientRunId: "client-1" });
    emitText(harness, { seq: 1, text: "a", delta: "a" });
    emitText(harness, { seq: 2, text: "ab", delta: "b" });
    emitText(harness, { seq: 3, text: "abc", delta: "c" });
    // One socket frame so far, but the chat buffer the final reply is built
    // from has seen all three events.
    expect(harness.agentFrames()).toHaveLength(1);
    expect(harness.chatRunState.buffers.get("client-1")).toBe("abc");
  });
});
