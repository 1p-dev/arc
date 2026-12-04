import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../config/config.js";
import { resetAgentRunContextForTest } from "../infra/agent-events.js";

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
  createToolEventRecipientRegistry,
} from "./server-chat.js";

const CHAT_KEY = "agent:main:aa:0d1f2e3a";
const RUNNER_RUN_ID = "runner-77";
const CLIENT_RUN_ID = "client-11";

/**
 * A chat's run tells the run status on the phones (`onRunProgress`, which
 * feeds `push/run-push.ts`) that it started, started a tool, wrote more, and
 * ended, with how. Driven through the real agent-event handler with a
 * chat-linked run. A listener that throws costs the run nothing.
 */
type RunEvent = Parameters<NonNullable<AgentEventHandlerOptions["onRunProgress"]>>[0];

function build(
  onRunProgress: (event: RunEvent) => void,
  extra: Partial<Pick<AgentEventHandlerOptions, "onMalformedToolCallFailure">> = {},
) {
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
    onRunProgress,
    ...extra,
  });
  chatRunState.registry.add(RUNNER_RUN_ID, { sessionKey: CHAT_KEY, clientRunId: CLIENT_RUN_ID });
  return { handler, broadcast, chatRunState };
}

function event(stream: "lifecycle" | "assistant" | "tool", seq: number, data: Record<string, unknown>) {
  return { runId: RUNNER_RUN_ID, seq, stream, ts: 1_700_000_000_000 + seq, sessionKey: CHAT_KEY, data };
}

describe("agent-event handler: a chat's run tells the phones' run status", () => {
  beforeEach(() => {
    vi.mocked(loadConfig).mockReturnValue({});
    resetAgentRunContextForTest();
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    vi.restoreAllMocks();
  });

  it("hears the start, each tool's start, the reply so far and the end, by the client's run id", () => {
    const heard: RunEvent[] = [];
    const { handler } = build((runEvent) => heard.push(runEvent));
    handler(event("lifecycle", 1, { phase: "start", startedAt: 1_700_000_000_000 }));
    handler(event("tool", 2, { phase: "start", name: "web_search", toolCallId: "t1" }));
    handler(event("tool", 3, { phase: "result", name: "web_search", toolCallId: "t1" }));
    handler(event("assistant", 4, { text: "[*] Reading\nHere" }));
    handler(event("lifecycle", 5, { phase: "end" }));
    expect(heard.map((runEvent) => runEvent.type)).toEqual(["start", "tool", "text", "end"]);
    expect(heard[0]).toEqual({ type: "start", chatId: CHAT_KEY, runId: CLIENT_RUN_ID, startedAtMs: 1_700_000_000_000 });
    expect(heard[1]).toEqual({ type: "tool", chatId: CHAT_KEY, runId: CLIENT_RUN_ID, toolName: "web_search" });
    expect(heard[2]).toMatchObject({ type: "text", text: "[*] Reading\nHere" });
    expect(heard[3]).toEqual({ type: "end", chatId: CHAT_KEY, runId: CLIENT_RUN_ID, outcome: "done" });
  });

  it("says a failed run failed and a stopped run stopped", () => {
    const heard: RunEvent[] = [];
    const failed = build((runEvent) => heard.push(runEvent));
    failed.handler(event("lifecycle", 1, { phase: "start" }));
    failed.handler(event("lifecycle", 2, { phase: "error", error: "provider unavailable" }));
    resetAgentRunContextForTest();
    const stopped = build((runEvent) => heard.push(runEvent));
    stopped.handler(event("lifecycle", 1, { phase: "start" }));
    stopped.chatRunState.abortedRuns.set(CLIENT_RUN_ID, Date.now());
    stopped.handler(event("lifecycle", 2, { phase: "end", aborted: true, stopReason: "aborted" }));
    expect(
      heard.filter((runEvent) => runEvent.type === "end").map((runEvent) => "outcome" in runEvent && runEvent.outcome),
    ).toEqual(["failed", "stopped"]);
  });

  it("a malformed tool call whose recovery is queued has not ended the run, and one with no recovery has", () => {
    const heard: RunEvent[] = [];
    const recovered = build((runEvent) => heard.push(runEvent), { onMalformedToolCallFailure: () => true });
    recovered.handler(event("lifecycle", 1, { phase: "start" }));
    recovered.handler(
      event("lifecycle", 2, {
        phase: "error",
        error: "bad tool call",
        malformedToolCall: { toolName: "exec", parseError: "Unexpected end of JSON input" },
      }),
    );
    expect(heard.map((runEvent) => runEvent.type)).toEqual(["start"]);
    resetAgentRunContextForTest();
    const notRecovered = build((runEvent) => heard.push(runEvent), { onMalformedToolCallFailure: () => false });
    notRecovered.handler(event("lifecycle", 1, { phase: "start" }));
    notRecovered.handler(
      event("lifecycle", 2, {
        phase: "error",
        error: "bad tool call",
        malformedToolCall: { toolName: "exec", parseError: "Unexpected end of JSON input" },
      }),
    );
    expect(heard.map((runEvent) => runEvent.type)).toEqual(["start", "start", "end"]);
  });

  it("a listener that throws costs the run nothing", () => {
    const { handler, broadcast } = build(() => {
      throw new Error("listener broke");
    });
    handler(event("lifecycle", 1, { phase: "start" }));
    handler(event("assistant", 2, { text: "Here is the export." }));
    expect(() => handler(event("lifecycle", 3, { phase: "end" }))).not.toThrow();
    const finals = broadcast.mock.calls.filter(
      ([name, payload]) => name === "chat" && (payload as { state?: string }).state === "final",
    );
    expect(finals).toHaveLength(1);
  });
});
