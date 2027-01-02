import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../config/config.js";
import { registerAgentRunContext, resetAgentRunContextForTest, type AgentRunContext } from "../infra/agent-events.js";
import { resolveSentryVisibility } from "../infra/sentry-visibility.js";
import { markGatewayDraining, resetAllLanes } from "../process/command-queue.js";

const persistGatewaySessionLifecycleEventMock = vi.fn();

const noteGatewayInterruptedRunMock = vi.hoisted(() => vi.fn());
const markRunActiveMock = vi.hoisted(() => vi.fn());
const markRunEndedMock = vi.hoisted(() => vi.fn());

// The auto-continuation marker is runtime state now (chunk 19 moved it out of
// the plugin, and the globalThis functions it used to publish went with it),
// so these cases double the module the reader binds rather than the bridge.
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
  markRunActive: markRunActiveMock,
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

import {
  createAgentEventHandler,
  createChatRunState,
  createSessionEventSubscriberRegistry,
  createToolEventRecipientRegistry,
} from "./server-chat.js";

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

describe("agent event handler", () => {
  beforeEach(() => {
    resetAllLanes();
    noteGatewayInterruptedRunMock.mockClear();
    markRunActiveMock.mockClear();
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
    await new Promise<void>((resolve) => setImmediate(resolve));
    resetAgentRunContextForTest();
  });

  function createHarness(params?: {
    now?: number;
    resolveSessionKeyForRun?: (runId: string) => string | undefined;
    onTeamChatTerminalFailure?: (failure: {
      runId: string;
      outcome: "error" | "aborted" | "timeout";
      runContext: AgentRunContext | undefined;
    }) => void;
    onMalformedToolCallFailure?: Parameters<typeof createAgentEventHandler>[0]["onMalformedToolCallFailure"];
  }) {
    const nowSpy = params?.now === undefined ? undefined : vi.spyOn(Date, "now").mockReturnValue(params.now);
    const broadcast = vi.fn();
    const broadcastToConnIds = vi.fn();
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
      resolveSessionKeyForRun: params?.resolveSessionKeyForRun ?? (() => undefined),
      clearAgentRunContext,
      toolEventRecipients,
      sessionEventSubscribers,
      onTeamChatTerminalFailure: params?.onTeamChatTerminalFailure,
      onMalformedToolCallFailure: params?.onMalformedToolCallFailure,
    });

    return {
      nowSpy,
      broadcast,
      broadcastToConnIds,
      nodeSendToSession,
      agentRunSeq,
      chatRunState,
      toolEventRecipients,
      sessionEventSubscribers,
      clearAgentRunContext,
      handler,
    };
  }

  function emitRun1AssistantText(
    harness: ReturnType<typeof createHarness>,
    text: string,
  ): ReturnType<typeof createHarness> {
    harness.chatRunState.registry.add("run-1", {
      sessionKey: "session-1",
      clientRunId: "client-1",
    });
    harness.handler({
      runId: "run-1",
      seq: 1,
      stream: "assistant",
      ts: Date.now(),
      data: { text },
    });
    return harness;
  }

  function chatBroadcastCalls(broadcast: ReturnType<typeof vi.fn>) {
    return broadcast.mock.calls.filter(([event]) => event === "chat");
  }

  function sessionChatCalls(nodeSendToSession: ReturnType<typeof vi.fn>) {
    return nodeSendToSession.mock.calls.filter(([, event]) => event === "chat");
  }

  const FALLBACK_LIFECYCLE_DATA = {
    phase: "fallback",
    selectedProvider: "fireworks",
    selectedModel: "fireworks/minimax-m2p5",
    activeProvider: "deepinfra",
    activeModel: "moonshotai/Kimi-K2.5",
  } as const;

  function emitLifecycleEnd(handler: ReturnType<typeof createHarness>["handler"], runId: string, seq = 2) {
    handler({
      runId,
      seq,
      stream: "lifecycle",
      ts: Date.now(),
      data: { phase: "end" },
    });
  }

  function emitFallbackLifecycle(params: {
    handler: ReturnType<typeof createHarness>["handler"];
    runId: string;
    seq?: number;
    sessionKey?: string;
  }) {
    params.handler({
      runId: params.runId,
      seq: params.seq ?? 1,
      stream: "lifecycle",
      ts: Date.now(),
      ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
      data: { ...FALLBACK_LIFECYCLE_DATA },
    });
  }

  function expectSingleAgentBroadcastPayload(broadcast: ReturnType<typeof vi.fn>) {
    const broadcastAgentCalls = broadcast.mock.calls.filter(([event]) => event === "agent");
    expect(broadcastAgentCalls).toHaveLength(1);
    return broadcastAgentCalls[0]?.[1] as {
      runId?: string;
      sessionKey?: string;
      stream?: string;
      data?: Record<string, unknown>;
    };
  }

  function expectSingleFinalChatPayload(broadcast: ReturnType<typeof vi.fn>) {
    const chatCalls = chatBroadcastCalls(broadcast);
    expect(chatCalls).toHaveLength(1);
    const payload = chatCalls[0]?.[1] as {
      state?: string;
      message?: unknown;
    };
    expect(payload.state).toBe("final");
    return payload;
  }

  function registerTeamChatRun(runId: string): AgentRunContext {
    const runContext: AgentRunContext = {
      sessionKey: "agent:researcher:a2a:main",
      teamChat: {
        record: {
          threadId: "thread-1",
          fromAgentId: "main",
          fromSessionKey: "agent:main:main",
          toAgentId: "researcher",
          toSessionKey: "agent:researcher:a2a:main",
          deliveryMode: "wake",
          direction: "incoming",
          runId,
        },
        captureReply: true,
        runId,
        sessionKey: "agent:researcher:a2a:main",
        replyRoute: { deliver: false, channel: "webchat" },
      },
    };
    registerAgentRunContext(runId, runContext);
    return runContext;
  }

  it("reports a terminal team-chat error before clearing its run context", () => {
    const onTeamChatTerminalFailure = vi.fn();
    const { clearAgentRunContext, handler } = createHarness({ onTeamChatTerminalFailure });
    const runContext = registerTeamChatRun("run-team-error");

    handler({
      runId: "run-team-error",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      data: { phase: "error", error: "provider failed" },
    });

    expect(onTeamChatTerminalFailure).toHaveBeenCalledWith({
      runId: "run-team-error",
      outcome: "error",
      runContext,
    });
    expect(onTeamChatTerminalFailure.mock.invocationCallOrder[0]).toBeLessThan(
      clearAgentRunContext.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER,
    );
  });

  it("ignores attempt-level fallback errors for team-chat failure delivery", () => {
    const onTeamChatTerminalFailure = vi.fn();
    const { clearAgentRunContext, handler } = createHarness({ onTeamChatTerminalFailure });
    registerTeamChatRun("run-team-fallback");

    handler({
      runId: "run-team-fallback",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      data: { phase: "error", error: "candidate failed", fallbackPending: true },
    });

    expect(onTeamChatTerminalFailure).not.toHaveBeenCalled();
    expect(clearAgentRunContext).not.toHaveBeenCalled();
  });

  it("queues malformed tool-call recovery before clearing context and defers team failure", () => {
    const onTeamChatTerminalFailure = vi.fn();
    const onMalformedToolCallFailure = vi.fn(() => true);
    const { clearAgentRunContext, handler } = createHarness({
      onTeamChatTerminalFailure,
      onMalformedToolCallFailure,
    });
    const runContext = registerTeamChatRun("run-malformed-tool");
    runContext.inputSystemEntry = {
      type: "tool-call-recovery",
      text: "Retry.",
      idempotencyKey: "root:tool-call-recovery:1",
      data: { rootRunId: "root", attempt: 1 },
    };
    runContext.delivery = { deliver: false, channel: "webchat" };
    registerAgentRunContext("run-malformed-tool", runContext);

    handler({
      runId: "run-malformed-tool",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      data: {
        phase: "error",
        error: "Unexpected end of JSON input",
        malformedToolCall: {
          toolName: "teammate",
          parseError: "Unexpected end of JSON input",
        },
      },
    });

    expect(onMalformedToolCallFailure).toHaveBeenCalledWith({
      runId: "run-malformed-tool",
      sessionKey: "agent:researcher:a2a:main",
      malformedToolCall: {
        toolName: "teammate",
        parseError: "Unexpected end of JSON input",
      },
      runContext,
    });
    expect(onMalformedToolCallFailure.mock.invocationCallOrder[0]).toBeLessThan(
      clearAgentRunContext.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER,
    );
    expect(onTeamChatTerminalFailure).not.toHaveBeenCalled();
  });

  it("keeps the run open for a structured attempt error", () => {
    const onTeamChatTerminalFailure = vi.fn();
    const { clearAgentRunContext, handler } = createHarness({ onTeamChatTerminalFailure });
    registerTeamChatRun("run-team-retry");

    handler({
      runId: "run-team-retry",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      data: { phase: "attempt_error", error: "candidate failed" },
    });

    expect(onTeamChatTerminalFailure).not.toHaveBeenCalled();
    expect(clearAgentRunContext).not.toHaveBeenCalled();
    expect(persistGatewaySessionLifecycleEventMock).not.toHaveBeenCalled();
  });

  it("does not report an error while an internal continuation is pending", () => {
    const onTeamChatTerminalFailure = vi.fn();
    const { handler } = createHarness({ onTeamChatTerminalFailure });
    registerTeamChatRun("run-team-continuation");
    autoContinuation.peek.mockReturnValue({
      kind: "tools_load",
      continuationId: "continuation-pending",
      scheduledAt: Date.now(),
      expiresAt: Date.now() + 10_000,
    });

    handler({
      runId: "run-team-continuation",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      data: { phase: "error", error: "run yielded" },
    });

    expect(onTeamChatTerminalFailure).not.toHaveBeenCalled();
  });

  it.each([
    ["waited the overload out and failed", true, { phase: "error", error: "Overloaded" }, true],
    ["failed on the overload with no wait", false, { phase: "error", error: "x", overloadedEnd: "partway" }, true],
    [
      "failed on a cut connection",
      false,
      { phase: "error", error: "LLM request failed: network connection was interrupted.", connectionCutEnd: true },
      true,
    ],
    ["waited the overload out and answered", true, { phase: "end" }, undefined],
    ["answered after a cut connection", false, { phase: "end", connectionCutEnd: true }, undefined],
    ["failed for another reason", false, { phase: "error", error: "Bad request" }, undefined],
  ] as const)("persists whether a sender got no answer when its run %s", async (_what, waited, end, unanswered) => {
    const { handler } = createHarness();
    registerTeamChatRun("run-overload");
    const emit = (seq: number, data: Record<string, unknown>) =>
      handler({ runId: "run-overload", seq, stream: "lifecycle", ts: Date.now(), data });
    if (waited) {
      emit(1, { phase: "provider_wait", text: "ChatGPT is overloaded." });
    }
    emit(waited ? 2 : 1, { ...end });
    await vi.waitFor(() =>
      expect(persistGatewaySessionLifecycleEventMock).toHaveBeenCalledWith(
        expect.objectContaining({
          startedBy: { sessionKey: "agent:main:main", ...(unanswered ? { unanswered } : {}) },
        }),
      ),
    );
  });

  // Arc lane F: a halted session's halt is lifted only by a turn its own
  // manager's message starts, so the run's start is persisted with the sender.
  it("persists a run's start with the session whose message started it", async () => {
    const { handler } = createHarness();
    registerTeamChatRun("run-resume");
    handler({ runId: "run-resume", seq: 1, stream: "lifecycle", ts: Date.now(), data: { phase: "start" } });
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(persistGatewaySessionLifecycleEventMock).toHaveBeenCalledWith(
      expect.objectContaining({ turnFrom: "agent:main:main" }),
    );
  });

  // Arc lane F review, re-check 2: a manager's steer starts its session's turn
  // through the agent method, with no team-chat record; its provenance names
  // the manager.
  it("persists a run's start with the session its input provenance names", async () => {
    const { handler } = createHarness();
    registerAgentRunContext("run-steer", {
      sessionKey: "agent:main:subagent:worker",
      inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:subagent:lead", sourceTool: "subagents" },
    });
    handler({ runId: "run-steer", seq: 1, stream: "lifecycle", ts: Date.now(), data: { phase: "start" } });
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(persistGatewaySessionLifecycleEventMock).toHaveBeenCalledWith(
      expect.objectContaining({ turnFrom: "agent:main:subagent:lead" }),
    );
  });

  it("persists a run's start with the time its message was queued", async () => {
    const { handler } = createHarness();
    registerAgentRunContext("run-queued", {
      sessionKey: "agent:main:subagent:worker",
      inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:subagent:lead", sourceTool: "teammate" },
      queuedAt: 1_000,
    });
    handler({ runId: "run-queued", seq: 1, stream: "lifecycle", ts: Date.now(), data: { phase: "start" } });
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(persistGatewaySessionLifecycleEventMock).toHaveBeenCalledWith(
      expect.objectContaining({ turnFrom: "agent:main:subagent:lead", queuedAt: 1_000 }),
    );
  });

  it("persists a start with no sender when no message started it", async () => {
    const { handler } = createHarness();
    registerAgentRunContext("run-timer", { sessionKey: "agent:researcher:a2a:main" });
    handler({ runId: "run-timer", seq: 1, stream: "lifecycle", ts: Date.now(), data: { phase: "start" } });
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(persistGatewaySessionLifecycleEventMock).toHaveBeenCalledOnce();
    expect(persistGatewaySessionLifecycleEventMock.mock.calls[0]?.[0]).not.toHaveProperty("turnFrom");
  });

  it("does not clear a pending tools-load continuation for an uncorrelated run", () => {
    const clear = autoContinuation.clear;
    const { handler } = createHarness();
    registerAgentRunContext("run-user", {
      sessionKey: "agent:main:main",
      inputProvenance: { kind: "external_user" },
    });

    handler({
      runId: "run-user",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      data: { phase: "start" },
    });

    expect(clear).not.toHaveBeenCalled();

    registerAgentRunContext("run-legacy-tools-load", {
      sessionKey: "agent:main:main",
      inputProvenance: {
        kind: "internal_system",
        sourceSessionKey: "agent:main:main",
        sourceTool: "tools_load",
      },
    });
    handler({
      runId: "run-legacy-tools-load",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      data: { phase: "start" },
    });

    expect(clear).not.toHaveBeenCalled();
  });

  it("clears only the correlated tools-load continuation when that run starts", () => {
    const clear = autoContinuation.clear;
    const { handler } = createHarness();
    registerAgentRunContext("run-tools-load", {
      sessionKey: "agent:main:main",
      inputProvenance: {
        kind: "internal_system",
        sourceSessionKey: "agent:main:main",
        sourceTool: "tools_load",
        continuationId: "continuation-1",
      },
    });

    handler({
      runId: "run-tools-load",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      data: { phase: "start" },
    });

    expect(clear).toHaveBeenCalledWith("agent:main:main", "continuation-1");
  });

  it.each([
    ["aborted", "aborted"],
    ["timeout", "timeout"],
  ] as const)("reports an explicitly %s target run", (outcome, stopReason) => {
    const onTeamChatTerminalFailure = vi.fn();
    const { chatRunState, handler } = createHarness({ onTeamChatTerminalFailure });
    const runId = `run-team-${outcome}`;
    const runContext = registerTeamChatRun(runId);
    chatRunState.abortedRuns.set(runId, Date.now());

    handler({
      runId,
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      data: { phase: "end", aborted: true, stopReason },
    });

    expect(onTeamChatTerminalFailure).toHaveBeenCalledWith({ runId, outcome, runContext });
  });

  it("records a gateway stop that took the turn away, with what the client saw", () => {
    // #546: `aborted` alone reads identically to the user pressing stop, so
    // the agent's next turn cannot tell them apart. Written SYNCHRONOUSLY on
    // this branch on purpose: deferLifecycleDurability runs in setImmediate
    // and a shutdown outruns it -- measured, markRunEnded is deferred the same
    // way and did not run for an interrupted run, leaving its marker stale.
    const { chatRunState, handler } = createHarness();
    const runId = "run-stopped-mid-answer";
    chatRunState.abortedRuns.set(runId, Date.now());
    // What the client actually received, not what was accumulated.
    chatRunState.deltaLastBroadcastLen.set(runId, 12);
    chatRunState.buffers.set(runId, "much longer accumulated text");
    markGatewayDraining("stop");

    handler({
      runId,
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      sessionKey: "agent:main:main",
      data: { phase: "end", aborted: true, stopReason: "aborted" },
    });

    expect(noteGatewayInterruptedRunMock).toHaveBeenCalledTimes(1);
    expect(noteGatewayInterruptedRunMock).toHaveBeenCalledWith(
      expect.objectContaining({ runId, interruptedBy: "stop", deliveredChars: 12 }),
    );
  });

  it("clears the active-run marker synchronously, so a stop cannot outrun it", () => {
    // #549: a deferred clear does not run before the process exits, and the
    // next boot's sweep then reads the surviving marker as an interrupted run
    // -- reporting a turn that finished cleanly as cut short and telling the
    // model to resume work already done. Asserted WITHOUT awaiting anything:
    // if the call moves back behind a setImmediate this goes red.
    const { handler } = createHarness();
    const runId = "run-finished-cleanly";

    handler({
      runId,
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      sessionKey: "agent:main:main",
      data: { phase: "end" },
    });

    expect(markRunEndedMock).toHaveBeenCalledWith({ runId });
  });

  it("records a shutdown abort, which never touches the chat abort-marker set", () => {
    // The live shape on mai, and the one the first version missed: a shutdown
    // tears the run down through abortEmbeddedPiRun, so chatRunState.abortedRuns
    // is EMPTY and only the event carries `aborted: true`. The run then takes
    // the ordinary finalise branch, not the aborted one.
    const { chatRunState, handler } = createHarness();
    const runId = "run-killed-by-shutdown";
    chatRunState.deltaLastBroadcastLen.set(runId, 9);
    markGatewayDraining("stop");

    handler({
      runId,
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      sessionKey: "agent:main:main",
      data: { phase: "end", aborted: true, stopReason: "aborted" },
    });

    expect(noteGatewayInterruptedRunMock).toHaveBeenCalledWith(
      expect.objectContaining({ runId, interruptedBy: "stop", deliveredChars: 9 }),
    );
  });

  it("keeps a deploy-aborted chat turn's marker and asks for it to be resumed at the next boot", () => {
    // mai, 2026-09-24: a deploy's SIGTERM drains as a stop. The turn is owed a
    // continuation when the runtime comes back, and the marker is the only
    // thing the next boot resumes from.
    const { handler } = createHarness();
    const runId = "run-cut-by-deploy";
    markGatewayDraining("stop");

    handler({
      runId,
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      sessionKey: "agent:main:main",
      data: { phase: "end", aborted: true, stopReason: "aborted" },
    });

    expect(noteGatewayInterruptedRunMock).toHaveBeenCalledWith(
      expect.objectContaining({ runId, interruptedBy: "stop", resumeAtNextBoot: true }),
    );
    expect(markRunEndedMock).not.toHaveBeenCalled();
  });

  it("labels a restart as a restart, not a stop", () => {
    // site_admin restart reaches this same branch, and a restart is coming
    // back while a stop may not -- the user-facing copy differs on exactly
    // that. Hardcoding "stop" mislabelled every restart-interrupted turn, and
    // the live pass would have written the wrong one.
    const { chatRunState, handler } = createHarness();
    const runId = "run-restarted-mid-answer";
    chatRunState.abortedRuns.set(runId, Date.now());
    chatRunState.deltaLastBroadcastLen.set(runId, 7);
    markGatewayDraining("restart");

    handler({
      runId,
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      sessionKey: "agent:main:main",
      data: { phase: "end", aborted: true, stopReason: "aborted" },
    });

    expect(noteGatewayInterruptedRunMock).toHaveBeenCalledWith(
      expect.objectContaining({ interruptedBy: "restart", deliveredChars: 7 }),
    );
  });

  it("records nothing for a run the user aborted while the gateway is healthy", () => {
    const { chatRunState, handler } = createHarness();
    const runId = "run-user-stopped";
    chatRunState.abortedRuns.set(runId, Date.now());
    chatRunState.deltaLastBroadcastLen.set(runId, 5);

    handler({
      runId,
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      sessionKey: "agent:main:main",
      data: { phase: "end", aborted: true, stopReason: "aborted" },
    });

    expect(noteGatewayInterruptedRunMock).not.toHaveBeenCalled();
  });

  it("reports a structured embedded timeout without a gateway abort marker", () => {
    const onTeamChatTerminalFailure = vi.fn();
    const { handler } = createHarness({ onTeamChatTerminalFailure });
    const runId = "run-team-embedded-timeout";
    const runContext = registerTeamChatRun(runId);

    handler({
      runId,
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      data: {
        phase: "end",
        aborted: true,
        stopReason: "timeout",
        abortReason: "request_timeout",
      },
    });

    expect(onTeamChatTerminalFailure).toHaveBeenCalledWith({
      runId,
      outcome: "timeout",
      runContext,
    });
  });

  it("does not treat ordinary or internally aborted end events as target failures", () => {
    const onTeamChatTerminalFailure = vi.fn();
    const { handler } = createHarness({ onTeamChatTerminalFailure });
    registerTeamChatRun("run-team-end");
    registerTeamChatRun("run-team-yield");
    registerTeamChatRun("run-team-attempt-timeout");

    handler({
      runId: "run-team-end",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      data: { phase: "end" },
    });
    handler({
      runId: "run-team-yield",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      data: { phase: "end", aborted: true, stopReason: "aborted" },
    });
    handler({
      runId: "run-team-attempt-timeout",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      data: {
        phase: "attempt_timeout",
        aborted: true,
        stopReason: "timeout",
        abortReason: "request_timeout",
      },
    });

    expect(onTeamChatTerminalFailure).not.toHaveBeenCalled();
  });

  it("emits chat delta for assistant text-only events", () => {
    const { broadcast, nodeSendToSession, nowSpy } = emitRun1AssistantText(
      createHarness({ now: 1_000 }),
      "Hello world",
    );
    const chatCalls = chatBroadcastCalls(broadcast);
    expect(chatCalls).toHaveLength(1);
    const payload = chatCalls[0]?.[1] as {
      state?: string;
      message?: { content?: Array<{ text?: string }> };
    };
    expect(payload.state).toBe("delta");
    expect(payload.message?.content?.[0]?.text).toBe("Hello world");
    expect(sessionChatCalls(nodeSendToSession)).toHaveLength(1);
    nowSpy?.mockRestore();
  });

  it("strips inline directives from assistant chat events", () => {
    const { broadcast, nodeSendToSession, nowSpy } = emitRun1AssistantText(
      createHarness({ now: 1_000 }),
      "Hello [[reply_to_current]] world [[audio_as_voice]]",
    );
    const chatCalls = chatBroadcastCalls(broadcast);
    expect(chatCalls).toHaveLength(1);
    const payload = chatCalls[0]?.[1] as {
      message?: { content?: Array<{ text?: string }> };
    };
    expect(payload.message?.content?.[0]?.text).toBe("Hello  world ");
    expect(sessionChatCalls(nodeSendToSession)).toHaveLength(1);
    nowSpy?.mockRestore();
  });

  it("does not emit chat delta for NO_REPLY streaming text", () => {
    const { broadcast, nodeSendToSession, nowSpy } = emitRun1AssistantText(
      createHarness({ now: 1_000 }),
      " NO_REPLY  ",
    );
    expect(chatBroadcastCalls(broadcast)).toHaveLength(0);
    expect(sessionChatCalls(nodeSendToSession)).toHaveLength(0);
    nowSpy?.mockRestore();
  });

  it("does not include NO_REPLY text in chat final message", () => {
    const { broadcast, nodeSendToSession, chatRunState, handler, nowSpy } = createHarness({
      now: 2_000,
    });
    chatRunState.registry.add("run-2", { sessionKey: "session-2", clientRunId: "client-2" });

    handler({
      runId: "run-2",
      seq: 1,
      stream: "assistant",
      ts: Date.now(),
      data: { text: "NO_REPLY" },
    });
    emitLifecycleEnd(handler, "run-2");

    const payload = expectSingleFinalChatPayload(broadcast) as { message?: unknown };
    expect(payload.message).toBeUndefined();
    expect(sessionChatCalls(nodeSendToSession)).toHaveLength(1);
    nowSpy?.mockRestore();
  });

  it("suppresses NO_REPLY lead fragments and does not leak NO in final chat message", () => {
    const { broadcast, nodeSendToSession, chatRunState, handler, nowSpy } = createHarness({
      now: 2_100,
    });
    chatRunState.registry.add("run-3", { sessionKey: "session-3", clientRunId: "client-3" });

    for (const text of ["NO", "NO_", "NO_RE", "NO_REPLY"]) {
      handler({
        runId: "run-3",
        seq: 1,
        stream: "assistant",
        ts: Date.now(),
        data: { text },
      });
    }
    emitLifecycleEnd(handler, "run-3");

    const payload = expectSingleFinalChatPayload(broadcast) as { message?: unknown };
    expect(payload.message).toBeUndefined();
    expect(sessionChatCalls(nodeSendToSession)).toHaveLength(1);
    nowSpy?.mockRestore();
  });

  it("keeps final short replies like 'No' even when lead-fragment deltas are suppressed", () => {
    const { broadcast, nodeSendToSession, chatRunState, handler, nowSpy } = createHarness({
      now: 2_200,
    });
    chatRunState.registry.add("run-4", { sessionKey: "session-4", clientRunId: "client-4" });

    handler({
      runId: "run-4",
      seq: 1,
      stream: "assistant",
      ts: Date.now(),
      data: { text: "No" },
    });
    emitLifecycleEnd(handler, "run-4");

    const payload = expectSingleFinalChatPayload(broadcast) as {
      message?: { content?: Array<{ text?: string }> };
    };
    expect(payload.message?.content?.[0]?.text).toBe("No");
    expect(sessionChatCalls(nodeSendToSession)).toHaveLength(1);
    nowSpy?.mockRestore();
  });

  it("flushes buffered text as delta before final when throttle suppresses the latest chunk", () => {
    let now = 10_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    const { broadcast, nodeSendToSession, chatRunState, handler } = createHarness();
    chatRunState.registry.add("run-flush", {
      sessionKey: "session-flush",
      clientRunId: "client-flush",
    });

    handler({
      runId: "run-flush",
      seq: 1,
      stream: "assistant",
      ts: Date.now(),
      data: { text: "Hello" },
    });

    now = 10_100;
    handler({
      runId: "run-flush",
      seq: 1,
      stream: "assistant",
      ts: Date.now(),
      data: { text: "Hello world" },
    });

    emitLifecycleEnd(handler, "run-flush");

    const chatCalls = chatBroadcastCalls(broadcast);
    expect(chatCalls).toHaveLength(3);
    const firstPayload = chatCalls[0]?.[1] as { state?: string };
    const secondPayload = chatCalls[1]?.[1] as {
      state?: string;
      message?: { content?: Array<{ text?: string }> };
    };
    const thirdPayload = chatCalls[2]?.[1] as { state?: string };
    expect(firstPayload.state).toBe("delta");
    expect(secondPayload.state).toBe("delta");
    expect(secondPayload.message?.content?.[0]?.text).toBe("Hello world");
    expect(thirdPayload.state).toBe("final");
    expect(sessionChatCalls(nodeSendToSession)).toHaveLength(3);
    nowSpy.mockRestore();
  });

  it("preserves pre-tool assistant text when later segments stream as non-prefix snapshots", () => {
    let now = 10_500;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    const { broadcast, nodeSendToSession, chatRunState, handler } = createHarness();
    chatRunState.registry.add("run-segmented", {
      sessionKey: "session-segmented",
      clientRunId: "client-segmented",
    });

    handler({
      runId: "run-segmented",
      seq: 1,
      stream: "assistant",
      ts: Date.now(),
      data: { text: "Before tool call", delta: "Before tool call" },
    });

    now = 10_700;
    handler({
      runId: "run-segmented",
      seq: 2,
      stream: "assistant",
      ts: Date.now(),
      data: { text: "After tool call", delta: "\nAfter tool call" },
    });

    emitLifecycleEnd(handler, "run-segmented", 3);

    const chatCalls = chatBroadcastCalls(broadcast);
    expect(chatCalls).toHaveLength(3);
    const secondPayload = chatCalls[1]?.[1] as {
      state?: string;
      message?: { content?: Array<{ text?: string }> };
    };
    const finalPayload = chatCalls[2]?.[1] as {
      state?: string;
      message?: { content?: Array<{ text?: string }> };
    };
    expect(secondPayload.state).toBe("delta");
    expect(secondPayload.message?.content?.[0]?.text).toBe("Before tool call\nAfter tool call");
    expect(finalPayload.state).toBe("final");
    expect(finalPayload.message?.content?.[0]?.text).toBe("Before tool call\nAfter tool call");
    expect(sessionChatCalls(nodeSendToSession)).toHaveLength(3);
    nowSpy.mockRestore();
  });

  it("flushes merged segmented text before final when latest segment is throttled", () => {
    let now = 10_800;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    const { broadcast, nodeSendToSession, chatRunState, handler } = createHarness();
    chatRunState.registry.add("run-segmented-flush", {
      sessionKey: "session-segmented-flush",
      clientRunId: "client-segmented-flush",
    });

    handler({
      runId: "run-segmented-flush",
      seq: 1,
      stream: "assistant",
      ts: Date.now(),
      data: { text: "Before tool call", delta: "Before tool call" },
    });

    now = 10_860;
    handler({
      runId: "run-segmented-flush",
      seq: 2,
      stream: "assistant",
      ts: Date.now(),
      data: { text: "After tool call", delta: "\nAfter tool call" },
    });

    emitLifecycleEnd(handler, "run-segmented-flush", 3);

    const chatCalls = chatBroadcastCalls(broadcast);
    expect(chatCalls).toHaveLength(3);
    const flushPayload = chatCalls[1]?.[1] as {
      state?: string;
      message?: { content?: Array<{ text?: string }> };
    };
    const finalPayload = chatCalls[2]?.[1] as {
      state?: string;
      message?: { content?: Array<{ text?: string }> };
    };
    expect(flushPayload.state).toBe("delta");
    expect(flushPayload.message?.content?.[0]?.text).toBe("Before tool call\nAfter tool call");
    expect(finalPayload.state).toBe("final");
    expect(finalPayload.message?.content?.[0]?.text).toBe("Before tool call\nAfter tool call");
    expect(sessionChatCalls(nodeSendToSession)).toHaveLength(3);
    nowSpy.mockRestore();
  });

  it("does not flush an extra delta when the latest text already broadcast", () => {
    let now = 11_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    const { broadcast, nodeSendToSession, chatRunState, handler } = createHarness();
    chatRunState.registry.add("run-no-dup-flush", {
      sessionKey: "session-no-dup-flush",
      clientRunId: "client-no-dup-flush",
    });

    handler({
      runId: "run-no-dup-flush",
      seq: 1,
      stream: "assistant",
      ts: Date.now(),
      data: { text: "Hello" },
    });

    now = 11_200;
    handler({
      runId: "run-no-dup-flush",
      seq: 1,
      stream: "assistant",
      ts: Date.now(),
      data: { text: "Hello world" },
    });

    emitLifecycleEnd(handler, "run-no-dup-flush");

    const chatCalls = chatBroadcastCalls(broadcast);
    expect(chatCalls).toHaveLength(3);
    expect(chatCalls.map(([, payload]) => (payload as { state?: string }).state)).toEqual(["delta", "delta", "final"]);
    expect(sessionChatCalls(nodeSendToSession)).toHaveLength(3);
    nowSpy.mockRestore();
  });

  it("cleans up agent run sequence tracking when lifecycle completes", () => {
    const { agentRunSeq, chatRunState, handler, nowSpy } = createHarness({ now: 2_500 });
    chatRunState.registry.add("run-cleanup", {
      sessionKey: "session-cleanup",
      clientRunId: "client-cleanup",
    });

    handler({
      runId: "run-cleanup",
      seq: 1,
      stream: "assistant",
      ts: Date.now(),
      data: { text: "done" },
    });
    expect(agentRunSeq.get("run-cleanup")).toBe(1);

    handler({
      runId: "run-cleanup",
      seq: 2,
      stream: "lifecycle",
      ts: Date.now(),
      data: { phase: "end" },
    });

    expect(agentRunSeq.has("run-cleanup")).toBe(false);
    expect(agentRunSeq.has("client-cleanup")).toBe(false);
    nowSpy?.mockRestore();
  });

  it("drops stale events that arrive after lifecycle completion", () => {
    const { broadcast, nodeSendToSession, chatRunState, handler, nowSpy } = createHarness({
      now: 2_500,
    });
    chatRunState.registry.add("run-stale-tail", {
      sessionKey: "session-stale-tail",
      clientRunId: "client-stale-tail",
    });

    handler({
      runId: "run-stale-tail",
      seq: 1,
      stream: "assistant",
      ts: Date.now(),
      data: { text: "done" },
    });
    emitLifecycleEnd(handler, "run-stale-tail");
    const errorCallsBeforeStaleEvent = broadcast.mock.calls.filter(
      ([event, payload]) => event === "agent" && (payload as { stream?: string }).stream === "error",
    ).length;
    const sessionChatCallsBeforeStaleEvent = sessionChatCalls(nodeSendToSession).length;

    handler({
      runId: "run-stale-tail",
      seq: 3,
      stream: "assistant",
      ts: Date.now(),
      data: { text: "late tail" },
    });

    const errorCalls = broadcast.mock.calls.filter(
      ([event, payload]) => event === "agent" && (payload as { stream?: string }).stream === "error",
    );
    expect(errorCalls).toHaveLength(errorCallsBeforeStaleEvent);
    expect(sessionChatCalls(nodeSendToSession)).toHaveLength(sessionChatCallsBeforeStaleEvent);
    nowSpy?.mockRestore();
  });

  it("flushes buffered chat delta before tool start events", () => {
    let now = 12_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    const { broadcast, broadcastToConnIds, nodeSendToSession, chatRunState, toolEventRecipients, handler } =
      createHarness({
        resolveSessionKeyForRun: () => "session-tool-flush",
      });

    chatRunState.registry.add("run-tool-flush", {
      sessionKey: "session-tool-flush",
      clientRunId: "client-tool-flush",
    });
    registerAgentRunContext("run-tool-flush", {
      sessionKey: "session-tool-flush",
      verboseLevel: "off",
    });
    toolEventRecipients.add("run-tool-flush", "conn-1");

    handler({
      runId: "run-tool-flush",
      seq: 1,
      stream: "assistant",
      ts: Date.now(),
      data: { text: "Before tool" },
    });

    // Throttled assistant update (within 150ms window).
    now = 12_050;
    handler({
      runId: "run-tool-flush",
      seq: 2,
      stream: "assistant",
      ts: Date.now(),
      data: { text: "Before tool expanded" },
    });

    handler({
      runId: "run-tool-flush",
      seq: 3,
      stream: "tool",
      ts: Date.now(),
      data: { phase: "start", name: "read", toolCallId: "tool-flush-1" },
    });

    const chatCalls = chatBroadcastCalls(broadcast);
    expect(chatCalls).toHaveLength(2);
    const flushedPayload = chatCalls[1]?.[1] as {
      state?: string;
      message?: { content?: Array<{ text?: string }> };
    };
    expect(flushedPayload.state).toBe("delta");
    expect(flushedPayload.message?.content?.[0]?.text).toBe("Before tool expanded");
    expect(sessionChatCalls(nodeSendToSession)).toHaveLength(2);

    expect(broadcastToConnIds).toHaveBeenCalledTimes(1);
    const flushCallOrder = broadcast.mock.invocationCallOrder[1] ?? 0;
    const toolCallOrder = broadcastToConnIds.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER;
    expect(flushCallOrder).toBeLessThan(toolCallOrder);
    nowSpy.mockRestore();
    resetAgentRunContextForTest();
  });

  it("routes tool events only to registered recipients when verbose is enabled", () => {
    const { broadcast, broadcastToConnIds, toolEventRecipients, handler } = createHarness({
      resolveSessionKeyForRun: () => "session-1",
    });

    registerAgentRunContext("run-tool", { sessionKey: "session-1", verboseLevel: "on" });
    toolEventRecipients.add("run-tool", "conn-1");

    handler({
      runId: "run-tool",
      seq: 1,
      stream: "tool",
      ts: Date.now(),
      data: { phase: "start", name: "read", toolCallId: "t1" },
    });

    expect(broadcast).not.toHaveBeenCalled();
    expect(broadcastToConnIds).toHaveBeenCalledTimes(1);
    resetAgentRunContextForTest();
  });

  it("broadcasts tool events to WS recipients even when verbose is off, but skips node send", () => {
    const { broadcastToConnIds, nodeSendToSession, toolEventRecipients, handler } = createHarness({
      resolveSessionKeyForRun: () => "session-1",
    });

    registerAgentRunContext("run-tool-off", { sessionKey: "session-1", verboseLevel: "off" });
    toolEventRecipients.add("run-tool-off", "conn-1");

    handler({
      runId: "run-tool-off",
      seq: 1,
      stream: "tool",
      ts: Date.now(),
      data: { phase: "start", name: "read", toolCallId: "t2" },
    });

    // Tool events always broadcast to registered WS recipients
    expect(broadcastToConnIds).toHaveBeenCalledTimes(1);
    // But node/channel subscribers should NOT receive when verbose is off
    const nodeToolCalls = nodeSendToSession.mock.calls.filter(([, event]) => event === "agent");
    expect(nodeToolCalls).toHaveLength(0);
    resetAgentRunContextForTest();
  });

  it("mirrors tool events to session subscribers so late-joining operator UIs can render them", () => {
    const { broadcastToConnIds, sessionEventSubscribers, handler } = createHarness({
      resolveSessionKeyForRun: () => "session-1",
    });

    registerAgentRunContext("run-session-tool", { sessionKey: "session-1", verboseLevel: "off" });
    sessionEventSubscribers.subscribe("conn-session");

    handler({
      runId: "run-session-tool",
      seq: 1,
      stream: "tool",
      ts: 1_234,
      data: {
        phase: "start",
        name: "exec",
        toolCallId: "tool-session-1",
        args: { command: "echo hi" },
      },
    });

    expect(broadcastToConnIds).toHaveBeenCalledTimes(1);
    expect(broadcastToConnIds).toHaveBeenCalledWith(
      "session.tool",
      expect.objectContaining({
        runId: "run-session-tool",
        sessionKey: "session-1",
        stream: "tool",
        ts: 1_234,
        data: expect.objectContaining({
          phase: "start",
          name: "exec",
          toolCallId: "tool-session-1",
          args: { command: "echo hi" },
        }),
      }),
      new Set(["conn-session"]),
      { dropIfSlow: true },
    );
    resetAgentRunContextForTest();
  });

  it("broadcasts terminal session status before deferred lifecycle persistence", async () => {
    const { broadcastToConnIds, sessionEventSubscribers, handler } = createHarness({
      resolveSessionKeyForRun: () => "session-finished",
    });

    sessionEventSubscribers.subscribe("conn-session");
    registerAgentRunContext("run-finished", {
      sessionKey: "session-finished",
      verboseLevel: "off",
    });

    handler({
      runId: "run-finished",
      seq: 1,
      stream: "lifecycle",
      ts: 1_000,
      data: {
        phase: "start",
        startedAt: 900,
      },
    });
    handler({
      runId: "run-finished",
      seq: 2,
      stream: "lifecycle",
      ts: 1_800,
      data: {
        phase: "end",
        startedAt: 900,
        endedAt: 1_700,
      },
    });

    const sessionsChangedCalls = broadcastToConnIds.mock.calls.filter(([event]) => event === "sessions.changed");
    expect(sessionsChangedCalls).toHaveLength(2);
    expect(sessionsChangedCalls[1]?.[1]).toEqual(
      expect.objectContaining({
        sessionKey: "session-finished",
        phase: "end",
        status: "done",
        startedAt: 900,
        endedAt: 1_700,
        runtimeMs: 800,
        updatedAt: 1_700,
        abortedLastRun: false,
      }),
    );
    expect(persistGatewaySessionLifecycleEventMock).not.toHaveBeenCalled();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(persistGatewaySessionLifecycleEventMock).toHaveBeenCalledWith({
      sessionKey: "session-finished",
      event: expect.objectContaining({
        runId: "run-finished",
        data: expect.objectContaining({ phase: "end" }),
      }),
    });
    resetAgentRunContextForTest();
  });

  it("strips tool output when verbose is on", () => {
    const { broadcastToConnIds, toolEventRecipients, handler } = createHarness({
      resolveSessionKeyForRun: () => "session-1",
    });

    registerAgentRunContext("run-tool-on", { sessionKey: "session-1", verboseLevel: "on" });
    toolEventRecipients.add("run-tool-on", "conn-1");

    handler({
      runId: "run-tool-on",
      seq: 1,
      stream: "tool",
      ts: Date.now(),
      data: {
        phase: "result",
        name: "agent_chat",
        toolCallId: "t3",
        result: {
          content: [{ type: "text", text: "secret" }],
          details: {
            teamChatMessages: [
              {
                message: "Reply while waiting",
                teamChat: {
                  threadId: "thread-1",
                  fromAgentId: "researcher",
                  fromSessionKey: "agent:researcher:main",
                  toAgentId: "main",
                  toSessionKey: "agent:main:main",
                  deliveryMode: "wake",
                  direction: "incoming",
                  runId: "target-run",
                },
              },
            ],
          },
        },
        partialResult: {
          content: [{ type: "text", text: "partial" }],
          details: {
            teamChatMessages: [
              {
                message: "Sent while waiting",
                teamChat: {
                  threadId: "thread-1",
                  fromAgentId: "main",
                  fromSessionKey: "agent:main:main",
                  toAgentId: "researcher",
                  toSessionKey: "agent:researcher:main",
                  deliveryMode: "wake",
                  direction: "outgoing",
                  runId: "target-run",
                },
              },
            ],
          },
        },
      },
    });

    expect(broadcastToConnIds).toHaveBeenCalledTimes(1);
    const payload = broadcastToConnIds.mock.calls[0]?.[1] as { data?: Record<string, unknown> };
    expect(payload.data?.result).toBeUndefined();
    expect(payload.data?.partialResult).toBeUndefined();
    expect(payload.data?.teamChatMessages).toEqual([
      expect.objectContaining({
        message: "Sent while waiting",
        teamChat: expect.objectContaining({ direction: "outgoing", runId: "target-run" }),
      }),
      expect.objectContaining({
        message: "Reply while waiting",
        teamChat: expect.objectContaining({ direction: "incoming", runId: "target-run" }),
      }),
    ]);
    resetAgentRunContextForTest();
  });

  // A coding agent sends with `teammate_send`, the send-only form of
  // `teammate`: its card reaches the open chat as teammate's does, and no
  // other tool's result is read for one.
  it.each([
    { name: "teammate", carried: true },
    { name: "teammate_send", carried: true },
    { name: "exec", carried: false },
  ])("carries the team-chat card of a $name result to the chat: $carried", ({ name, carried }) => {
    const { broadcastToConnIds, toolEventRecipients, handler } = createHarness({
      resolveSessionKeyForRun: () => "session-1",
    });
    registerAgentRunContext("run-send", { sessionKey: "session-1", verboseLevel: "on" });
    toolEventRecipients.add("run-send", "conn-1");

    handler({
      runId: "run-send",
      seq: 1,
      stream: "tool",
      ts: Date.now(),
      data: {
        phase: "result",
        name,
        toolCallId: "t-send",
        result: {
          details: {
            teamChatMessages: [
              {
                message: "The build is green.",
                teamChat: {
                  threadId: "thread-1",
                  fromAgentId: "coder",
                  fromSessionKey: "agent:coder:main",
                  toAgentId: "manager",
                  toSessionKey: "agent:manager:main",
                  deliveryMode: "wake",
                  direction: "outgoing",
                  runId: "target-run",
                },
              },
            ],
          },
        },
      },
    });

    const payload = broadcastToConnIds.mock.calls[0]?.[1] as { data?: Record<string, unknown> };
    expect(payload.data?.teamChatMessages ?? []).toEqual(
      carried ? [expect.objectContaining({ message: "The build is green." })] : [],
    );
    resetAgentRunContextForTest();
  });

  it("keeps what a tools_load attached on the stripped tool frame", () => {
    const { broadcastToConnIds, toolEventRecipients, handler } = createHarness({
      resolveSessionKeyForRun: () => "session-1",
    });

    registerAgentRunContext("run-tools-load", { sessionKey: "session-1", verboseLevel: "off" });
    toolEventRecipients.add("run-tools-load", "conn-1");

    handler({
      runId: "run-tools-load",
      seq: 1,
      stream: "tool",
      ts: Date.now(),
      data: {
        phase: "result",
        name: "tools_load",
        toolCallId: "t5",
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                status: "ok",
                loaded: ["job_create", "job_list"],
                toolsets: ["job-admin"],
                message: "Now available: ...",
              }),
            },
          ],
        },
      },
    });

    expect(broadcastToConnIds).toHaveBeenCalledTimes(1);
    const payload = broadcastToConnIds.mock.calls[0]?.[1] as { data?: Record<string, unknown> };
    expect(payload.data?.result).toBeUndefined();
    expect(payload.data?.toolsLoaded).toEqual({
      loaded: ["job_create", "job_list"],
      toolsets: ["job-admin"],
    });
    resetAgentRunContextForTest();
  });

  it("keeps tool output when verbose is full", () => {
    const { broadcastToConnIds, toolEventRecipients, handler } = createHarness({
      resolveSessionKeyForRun: () => "session-1",
    });

    registerAgentRunContext("run-tool-full", { sessionKey: "session-1", verboseLevel: "full" });
    toolEventRecipients.add("run-tool-full", "conn-1");

    const result = { content: [{ type: "text", text: "secret" }] };
    handler({
      runId: "run-tool-full",
      seq: 1,
      stream: "tool",
      ts: Date.now(),
      data: {
        phase: "result",
        name: "exec",
        toolCallId: "t4",
        result,
      },
    });

    expect(broadcastToConnIds).toHaveBeenCalledTimes(1);
    const payload = broadcastToConnIds.mock.calls[0]?.[1] as { data?: Record<string, unknown> };
    expect(payload.data?.result).toEqual(result);
    resetAgentRunContextForTest();
  });

  it("broadcasts fallback events to agent subscribers and node session", () => {
    const { broadcast, broadcastToConnIds, nodeSendToSession, handler } = createHarness({
      resolveSessionKeyForRun: () => "session-fallback",
    });

    emitFallbackLifecycle({ handler, runId: "run-fallback" });

    expect(broadcastToConnIds).not.toHaveBeenCalled();
    const payload = expectSingleAgentBroadcastPayload(broadcast);
    expect(payload.stream).toBe("lifecycle");
    expect(payload.data?.phase).toBe("fallback");
    expect(payload.sessionKey).toBe("session-fallback");
    expect(payload.data?.activeProvider).toBe("deepinfra");

    const nodeCalls = nodeSendToSession.mock.calls.filter(([, event]) => event === "agent");
    expect(nodeCalls).toHaveLength(1);
  });

  it("remaps chat-linked lifecycle runId to client runId", () => {
    const { broadcast, nodeSendToSession, chatRunState, handler } = createHarness({
      resolveSessionKeyForRun: () => "session-fallback",
    });
    chatRunState.registry.add("run-fallback-internal", {
      sessionKey: "session-fallback",
      clientRunId: "run-fallback-client",
    });

    emitFallbackLifecycle({ handler, runId: "run-fallback-internal" });

    const payload = expectSingleAgentBroadcastPayload(broadcast);
    expect(payload.runId).toBe("run-fallback-client");
    expect(payload.stream).toBe("lifecycle");
    expect(payload.data?.phase).toBe("fallback");

    const nodeCalls = nodeSendToSession.mock.calls.filter(([, event]) => event === "agent");
    expect(nodeCalls).toHaveLength(1);
    const nodePayload = nodeCalls[0]?.[2] as { runId?: string };
    expect(nodePayload.runId).toBe("run-fallback-client");
  });

  it("suppresses chat and node session events for non-control-UI-visible runs", () => {
    const { broadcast, nodeSendToSession, handler } = createHarness({
      resolveSessionKeyForRun: () => "session-hidden",
    });
    registerAgentRunContext("run-hidden", {
      sessionKey: "session-hidden",
      isControlUiVisible: false,
      verboseLevel: "off",
    });

    handler({
      runId: "run-hidden",
      seq: 1,
      stream: "assistant",
      ts: Date.now(),
      data: { text: "Reply from imessage" },
    });
    emitLifecycleEnd(handler, "run-hidden", 2);

    expect(chatBroadcastCalls(broadcast)).toHaveLength(0);
    expect(nodeSendToSession).not.toHaveBeenCalled();
  });

  it("uses agent event sessionKey when run-context lookup cannot resolve", () => {
    const { broadcast, handler } = createHarness({
      resolveSessionKeyForRun: () => undefined,
    });

    emitFallbackLifecycle({
      handler,
      runId: "run-fallback-session-key",
      sessionKey: "session-from-event",
    });

    const payload = expectSingleAgentBroadcastPayload(broadcast);
    expect(payload.sessionKey).toBe("session-from-event");
  });

  it("remaps chat-linked tool runId for non-full verbose payloads", () => {
    const { broadcastToConnIds, chatRunState, toolEventRecipients, handler } = createHarness({
      resolveSessionKeyForRun: () => "session-tool-remap",
    });

    chatRunState.registry.add("run-tool-internal", {
      sessionKey: "session-tool-remap",
      clientRunId: "run-tool-client",
    });
    registerAgentRunContext("run-tool-internal", {
      sessionKey: "session-tool-remap",
      verboseLevel: "on",
    });
    toolEventRecipients.add("run-tool-internal", "conn-1");

    handler({
      runId: "run-tool-internal",
      seq: 1,
      stream: "tool",
      ts: Date.now(),
      data: {
        phase: "result",
        name: "exec",
        toolCallId: "tool-remap-1",
        result: { content: [{ type: "text", text: "secret" }] },
      },
    });

    expect(broadcastToConnIds).toHaveBeenCalledTimes(1);
    const payload = broadcastToConnIds.mock.calls[0]?.[1] as { runId?: string };
    expect(payload.runId).toBe("run-tool-client");
    resetAgentRunContextForTest();
  });

  it("suppresses sentry ack-like chat output when showOk is false", () => {
    const { broadcast, nodeSendToSession, chatRunState, handler } = createHarness({
      now: 2_000,
    });
    chatRunState.registry.add("run-heartbeat", {
      sessionKey: "session-heartbeat",
      clientRunId: "client-heartbeat",
    });
    registerAgentRunContext("run-heartbeat", {
      sessionKey: "session-heartbeat",
      isSentry: true,
      verboseLevel: "off",
    });

    handler({
      runId: "run-heartbeat",
      seq: 1,
      stream: "assistant",
      ts: Date.now(),
      data: {
        text: "HEARTBEAT_OK Read HEARTBEAT.md if it exists (workspace context). Follow it strictly.",
      },
    });

    expect(chatBroadcastCalls(broadcast)).toHaveLength(0);
    expect(sessionChatCalls(nodeSendToSession)).toHaveLength(0);

    emitLifecycleEnd(handler, "run-heartbeat");

    const finalPayload = expectSingleFinalChatPayload(broadcast) as { message?: unknown };
    expect(finalPayload.message).toBeUndefined();
    expect(sessionChatCalls(nodeSendToSession)).toHaveLength(1);
  });

  it("keeps sentry alert text in final chat output when remainder exceeds ackMaxChars", () => {
    vi.mocked(loadConfig).mockReturnValue({
      agents: { defaults: { sentry: { ackMaxChars: 10 } } },
    });

    const { broadcast, chatRunState, handler } = createHarness({ now: 3_000 });
    chatRunState.registry.add("run-sentry-alert", {
      sessionKey: "session-sentry-alert",
      clientRunId: "client-sentry-alert",
    });
    registerAgentRunContext("run-sentry-alert", {
      sessionKey: "session-sentry-alert",
      isSentry: true,
      verboseLevel: "off",
    });

    handler({
      runId: "run-sentry-alert",
      seq: 1,
      stream: "assistant",
      ts: Date.now(),
      data: {
        text: "HEARTBEAT_OK Disk usage crossed 95 percent on /data and needs cleanup now.",
      },
    });

    emitLifecycleEnd(handler, "run-sentry-alert");

    const payload = expectSingleFinalChatPayload(broadcast) as {
      message?: { content?: Array<{ text?: string }> };
    };
    expect(payload.message?.content?.[0]?.text).toBe("Disk usage crossed 95 percent on /data and needs cleanup now.");
  });

  it("sends nothing about a passthrough run to operator sockets", () => {
    const { broadcast, broadcastToConnIds, sessionEventSubscribers, handler } = createHarness();
    // A sidebar-style subscriber, so the lifecycle sessions.changed site is live too.
    sessionEventSubscribers.subscribe("conn-sidebar");
    const passthroughKey = "agent:passthrough:openai:1063f0d5-a80a-48d9-922f-2b481bac65c0";
    registerAgentRunContext("chatcmpl_pt", { sessionKey: passthroughKey });

    handler({
      runId: "chatcmpl_pt",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      data: { phase: "start" },
    });
    handler({
      runId: "chatcmpl_pt",
      seq: 2,
      stream: "assistant",
      ts: Date.now(),
      data: { text: '{ "sections": [', delta: '{ "sections": [' },
    });
    // A seq gap on a passthrough run must not surface either.
    handler({
      runId: "chatcmpl_pt",
      seq: 4,
      stream: "assistant",
      ts: Date.now(),
      data: { text: '{ "sections": [ {"id": 1', delta: ' {"id": 1' },
    });
    handler({
      runId: "chatcmpl_pt",
      seq: 5,
      stream: "lifecycle",
      ts: Date.now(),
      data: { phase: "end" },
    });

    expect(broadcast).not.toHaveBeenCalled();
    expect(broadcastToConnIds).not.toHaveBeenCalled();

    // Control: an ordinary chat run on the same handler still fans out.
    registerAgentRunContext("run-main", { sessionKey: "agent:main:main" });
    handler({
      runId: "run-main",
      seq: 1,
      stream: "assistant",
      ts: Date.now(),
      data: { text: "hello", delta: "hello" },
    });
    const agentCalls = broadcast.mock.calls.filter(([event]) => event === "agent");
    expect(agentCalls).toHaveLength(1);
    expect(agentCalls[0][1].sessionKey).toBe("agent:main:main");
    handler({
      runId: "run-main",
      seq: 2,
      stream: "lifecycle",
      ts: Date.now(),
      data: { phase: "end" },
    });
    const sessionsChanged = broadcastToConnIds.mock.calls.filter(([event]) => event === "sessions.changed");
    expect(sessionsChanged).toHaveLength(1);
    expect(sessionsChanged[0][1].sessionKey).toBe("agent:main:main");
  });

  // #1211 review P2-2: only a session with a lead waits; a chat with none still reports its terminal failure.
  it("still fires onTeamChatTerminalFailure for a cooling run in a session with no lead (T-1210)", () => {
    const onTeamChatTerminalFailure = vi.fn();
    const { handler } = createHarness({ onTeamChatTerminalFailure });
    const runContext = registerTeamChatRun("run-wait-no-lead");
    handler({
      runId: "run-wait-no-lead",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      data: { phase: "error", error: "All accounts cooling down", cooldownResetAt: Date.now() + 60 * 60_000 },
    });
    expect(onTeamChatTerminalFailure).toHaveBeenCalledWith({ runId: "run-wait-no-lead", outcome: "error", runContext });
  });

  it("does not fire onTeamChatTerminalFailure when lifecycle error carries cooldownResetAt (T-1210)", () => {
    const onTeamChatTerminalFailure = vi.fn();
    const { handler } = createHarness({ onTeamChatTerminalFailure });
    registerAgentRunContext("run-wait-1", { sessionKey: "agent:local-ops:subagent:a2a-worker1" });
    handler({
      runId: "run-wait-1",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      sessionKey: "agent:local-ops:subagent:a2a-worker1",
      data: {
        phase: "error",
        error: "All accounts cooling down",
        cooldownResetAt: Date.now() + 60 * 60_000,
      },
    });
    expect(onTeamChatTerminalFailure).not.toHaveBeenCalled();
  });

  it("redacts lifecycle modelFailure and rawError before sending agent or chat events to subscribed nodes", () => {
    const { handler, broadcast, nodeSendToSession, chatRunState } = createHarness();
    const sessionKey = "agent:main:main";
    chatRunState.registry.add("run-node-vis", { sessionKey, clientRunId: "run-node-vis" });
    registerAgentRunContext("run-node-vis", { sessionKey, isControlUiVisible: true });

    handler({
      runId: "run-node-vis",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      sessionKey,
      data: {
        phase: "error",
        error: "Work: hit its usage limit.",
        rawError: "openai-codex:work rate limited",
        modelFailure: {
          reason: "rate_limit",
          provider: "openai-codex",
          title: "GPT-6.3 Astra can't answer right now",
          message: "Work: hit its usage limit.",
          action: { label: "Check accounts", path: "/admin/accounts" },
          attempts: [{ provider: "openai-codex", model: "gpt-6.3-astra", error: "Work hit limit" }],
          availableProviders: [],
          trace: [],
          why: "Work hit limit",
          errors: [],
          remedy: "Switch to Spare",
          noAnswer: {
            model: { ref: "openai-codex/gpt-6.3-astra", name: "GPT-6.3 Astra" },
            accounts: [{ name: "Work", profileId: "openai-codex:work", reason: "usage_limit", pool: "Work Pool" }],
            use: {
              ref: "openai-codex/gpt-6.2-astra",
              name: "GPT-6.2 Astra",
              account: "Spare",
              profileId: "openai-codex:spare",
              provider: "OpenAI",
              bill: "may_bill",
              billing: "plan",
            },
            mayHaveActed: false,
            ownMessage: true,
          },
        },
      },
    });

    const nodeAgentCalls = nodeSendToSession.mock.calls.filter(([, event]) => event === "agent");
    expect(nodeAgentCalls).toHaveLength(1);
    const nodeAgentSerialized = JSON.stringify(nodeAgentCalls[0]?.[2]);
    expect(nodeAgentSerialized).not.toContain("Work");
    expect(nodeAgentSerialized).not.toContain("Spare");
    expect(nodeAgentSerialized).not.toContain("openai-codex:work");
    expect(nodeAgentSerialized).not.toContain("Work Pool");
    expect(nodeAgentSerialized).not.toContain('"rawError"');
    expect(nodeAgentSerialized).not.toContain('"noAnswer"');

    const nodeChatCalls = nodeSendToSession.mock.calls.filter(([, event]) => event === "chat");
    expect(nodeChatCalls).toHaveLength(1);
    const nodeChatSerialized = JSON.stringify(nodeChatCalls[0]?.[2]);
    expect(nodeChatSerialized).not.toContain("Work");
    expect(nodeChatSerialized).not.toContain("openai-codex:work");

    const wsAgentCalls = broadcast.mock.calls.filter(([event]) => event === "agent");
    expect(wsAgentCalls).toHaveLength(1);
    expect(JSON.stringify(wsAgentCalls[0]?.[1])).toContain("openai-codex:work");
  });

  it("passes cronJobId from run context to markRunActive on lifecycle start", () => {
    const { handler } = createHarness();
    registerAgentRunContext("run-cron-1", { sessionKey: "agent:main:main", cronJobId: "job-abc" });
    registerAgentRunContext("run-user-1", { sessionKey: "agent:main:main" });

    handler({
      runId: "run-cron-1",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      data: { phase: "start" },
    });
    handler({
      runId: "run-user-1",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      data: { phase: "start" },
    });

    expect(markRunActiveMock).toHaveBeenNthCalledWith(1, {
      sessionKey: "agent:main:main",
      runId: "run-cron-1",
      cronJobId: "job-abc",
    });
    expect(markRunActiveMock).toHaveBeenNthCalledWith(2, {
      sessionKey: "agent:main:main",
      runId: "run-user-1",
    });
  });
});
