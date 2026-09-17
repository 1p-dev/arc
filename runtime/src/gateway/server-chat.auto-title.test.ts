/**
 * The run end hands the chat to the titler, and only ever behind the reply.
 *
 * Driven through the REAL agent-event handler with a CHAT-LINKED run -- a client
 * run id that differs from the runner's -- because that is the shape every
 * browser chat has and the shape a handler test most easily misses: today's
 * coalescing lane tested only unlinked runs and shipped an ordering bug that 145
 * green tests never reached.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../config/config.js";
import { resetAgentRunContextForTest } from "../infra/agent-events.js";

const scheduleAutoTitle = vi.hoisted(() => vi.fn());
// Resolves, because the handler defers durability with `.catch()` on whatever
// this returns; a bare vi.fn() returns undefined and throws off the event loop.
const persistGatewaySessionLifecycleEvent = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("./auto-title/titler.js", () => ({ scheduleAutoTitle }));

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
  createAgentEventHandler,
  type ChatRunState,
  createChatRunState,
  createSessionEventSubscriberRegistry,
  createToolEventRecipientRegistry,
} from "./server-chat.js";

const CHAT_KEY = "agent:main:aa:0d1f2e3a";
/** The runner's id. A linked chat run's frames carry the CLIENT's id instead. */
const RUNNER_RUN_ID = "runner-77";
const CLIENT_RUN_ID = "client-11";

function build() {
  const broadcast = vi.fn();
  const nodeSendToSession = vi.fn();
  const chatRunState: ChatRunState = createChatRunState();
  const handler = createAgentEventHandler({
    broadcast,
    broadcastToConnIds: vi.fn(),
    nodeSendToSession,
    agentRunSeq: new Map<string, number>(),
    chatRunState,
    resolveSessionKeyForRun: () => undefined,
    clearAgentRunContext: vi.fn(),
    toolEventRecipients: createToolEventRecipientRegistry(),
    sessionEventSubscribers: createSessionEventSubscriberRegistry(),
  });
  // What chat.send does: the runner's id maps to the client's run and its chat.
  chatRunState.registry.add(RUNNER_RUN_ID, { sessionKey: CHAT_KEY, clientRunId: CLIENT_RUN_ID });
  return { handler, broadcast, nodeSendToSession, chatRunState };
}

function lifecycle(phase: string, seq: number, data: Record<string, unknown> = {}) {
  return {
    runId: RUNNER_RUN_ID,
    seq,
    stream: "lifecycle" as const,
    ts: Date.now(),
    sessionKey: CHAT_KEY,
    data: { phase, ...data },
  };
}

describe("agent-event handler: server-side auto-title", () => {
  beforeEach(() => {
    vi.mocked(loadConfig).mockReturnValue({});
    scheduleAutoTitle.mockReset();
    persistGatewaySessionLifecycleEvent.mockClear();
    resetAgentRunContextForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("schedules the title for a chat-linked run, after the terminal chat frame", () => {
    const { handler, broadcast } = build();
    const order: string[] = [];
    broadcast.mockImplementation((event: string) => {
      order.push(`broadcast:${event}`);
    });
    scheduleAutoTitle.mockImplementation(() => {
      order.push("schedule");
    });

    handler(lifecycle("start", 1));
    handler({
      runId: RUNNER_RUN_ID,
      seq: 2,
      stream: "assistant",
      ts: Date.now(),
      sessionKey: CHAT_KEY,
      data: { text: "Here is the export." },
    });
    handler(lifecycle("end", 3));

    expect(scheduleAutoTitle).toHaveBeenCalledTimes(1);
    expect(scheduleAutoTitle).toHaveBeenCalledWith({ sessionKey: CHAT_KEY });

    // The reply's terminal frame is a `chat` broadcast carrying the CLIENT run
    // id. It must already be out when the titler is handed the chat.
    const finalIndex = order.lastIndexOf("broadcast:chat");
    expect(finalIndex, "the chat final must have been broadcast").toBeGreaterThanOrEqual(0);
    expect(order.indexOf("schedule")).toBeGreaterThan(finalIndex);

    const finals = broadcast.mock.calls
      .filter(([event]) => event === "chat")
      .map(([, payload]) => payload as { runId?: string; state?: string });
    expect(finals.at(-1)).toMatchObject({ runId: CLIENT_RUN_ID, state: "final" });
  });

  it("does not schedule a title for a run that failed", () => {
    const { handler } = build();
    handler(lifecycle("start", 1));
    handler(lifecycle("error", 2, { error: "boom" }));

    expect(scheduleAutoTitle).not.toHaveBeenCalled();
  });

  it("does not schedule a title for a run the operator stopped", () => {
    const { handler, chatRunState } = build();
    handler(lifecycle("start", 1));
    chatRunState.abortedRuns.set(CLIENT_RUN_ID, Date.now());
    handler(lifecycle("end", 2));

    expect(scheduleAutoTitle).not.toHaveBeenCalled();
  });

  it("does not schedule a title mid-run", () => {
    const { handler } = build();
    handler(lifecycle("start", 1));
    handler({
      runId: RUNNER_RUN_ID,
      seq: 2,
      stream: "tool",
      ts: Date.now(),
      sessionKey: CHAT_KEY,
      data: { phase: "start", name: "read_file" },
    });

    expect(scheduleAutoTitle).not.toHaveBeenCalled();
  });
});
