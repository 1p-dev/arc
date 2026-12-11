import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleAgentEnd, handleAgentStart } from "../agents/pi-embedded-subscribe.handlers.lifecycle.js";
import type { EmbeddedPiSubscribeContext } from "../agents/pi-embedded-subscribe.handlers.types.js";
import { loadConfig } from "../config/config.js";
import { onAgentEvent, registerAgentRunContext, resetAgentRunContextForTest } from "../infra/agent-events.js";
import { resolveSentryVisibility } from "../infra/sentry-visibility.js";

const persistGatewaySessionLifecycleEventMock = vi.fn();
const scheduleAutoTitleMock = vi.hoisted(() => vi.fn());

vi.mock("./session-lifecycle-state.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session-lifecycle-state.js")>();
  return {
    ...actual,
    persistGatewaySessionLifecycleEvent: (...args: unknown[]) => persistGatewaySessionLifecycleEventMock(...args),
  };
});

vi.mock("./auto-title/titler.js", () => ({
  scheduleAutoTitle: (...args: unknown[]) => scheduleAutoTitleMock(...args),
}));

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: vi.fn(() => ({})),
}));

vi.mock("../infra/sentry-visibility.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/sentry-visibility.js")>()),
  resolveSentryVisibility: vi.fn(() => ({ showOk: false, showAlerts: true, useIndicator: true })),
}));

import {
  createAgentEventHandler,
  createChatRunState,
  createSessionEventSubscriberRegistry,
  createToolEventRecipientRegistry,
} from "./server-chat.js";

const WORKER_KEY = "agent:arc-coder:subagent:a2a-worker-1";

async function flushImmediate(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("post-compaction-check lifecycle isolation (P2-1)", () => {
  beforeEach(() => {
    vi.mocked(loadConfig).mockReturnValue({});
    vi.mocked(resolveSentryVisibility).mockReturnValue({
      showOk: false,
      showAlerts: true,
      useIndicator: true,
    });
    persistGatewaySessionLifecycleEventMock.mockReset().mockResolvedValue(undefined);
    scheduleAutoTitleMock.mockReset();
    resetAgentRunContextForTest();
  });

  afterEach(() => {
    resetAgentRunContextForTest();
    vi.restoreAllMocks();
  });

  it("persists nothing, wakes no lead, and emits no frames for a post-compaction-check sub-run", async () => {
    const broadcast = vi.fn();
    const broadcastToConnIds = vi.fn();
    const nodeSendToSession = vi.fn();
    const sessionEventSubscribers = createSessionEventSubscriberRegistry();
    sessionEventSubscribers.subscribe("conn-operator");

    const handler = createAgentEventHandler({
      broadcast,
      broadcastToConnIds,
      nodeSendToSession,
      agentRunSeq: new Map<string, number>(),
      chatRunState: createChatRunState(),
      resolveSessionKeyForRun: () => undefined,
      clearAgentRunContext: vi.fn(),
      toolEventRecipients: createToolEventRecipientRegistry(),
      sessionEventSubscribers,
    });

    // First prove an ordinary run hits the lifecycle durability, broadcast, and title paths.
    handler({
      runId: "run-normal",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      sessionKey: WORKER_KEY,
      data: { phase: "start" },
    });
    handler({
      runId: "run-normal",
      seq: 2,
      stream: "lifecycle",
      ts: Date.now(),
      sessionKey: WORKER_KEY,
      data: { phase: "end" },
    });
    await flushImmediate();

    expect(persistGatewaySessionLifecycleEventMock).toHaveBeenCalledTimes(2);
    expect(scheduleAutoTitleMock).toHaveBeenCalledWith({ sessionKey: WORKER_KEY });
    expect(broadcastToConnIds.mock.calls.filter(([evt]) => evt === "sessions.changed")).toHaveLength(2);

    // Reset spies, then feed start/tool/assistant/end for a post-compaction-check sub-run.
    broadcast.mockClear();
    broadcastToConnIds.mockClear();
    nodeSendToSession.mockClear();
    persistGatewaySessionLifecycleEventMock.mockClear();
    scheduleAutoTitleMock.mockClear();

    const checkRunId = "run-parent:post-compaction-check:1";
    registerAgentRunContext(checkRunId, {
      sessionKey: WORKER_KEY,
      isControlUiVisible: false,
      inputSystemEntry: {
        type: "post-compaction-check",
        text: "Run post-compaction checks.",
        idempotencyKey: "post-compaction-check:op-1:1",
      },
    });

    handler({
      runId: checkRunId,
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      sessionKey: WORKER_KEY,
      data: { phase: "start" },
    });
    handler({
      runId: checkRunId,
      seq: 2,
      stream: "tool",
      ts: Date.now(),
      sessionKey: WORKER_KEY,
      data: { phase: "start", name: "pins" },
    });
    handler({
      runId: checkRunId,
      seq: 3,
      stream: "assistant",
      ts: Date.now(),
      sessionKey: WORKER_KEY,
      data: { text: "Checked.", delta: "Checked." },
    });
    handler({
      runId: checkRunId,
      seq: 4,
      stream: "lifecycle",
      ts: Date.now(),
      sessionKey: WORKER_KEY,
      data: { phase: "end" },
    });
    await flushImmediate();

    expect(broadcast).not.toHaveBeenCalled();
    expect(broadcastToConnIds).not.toHaveBeenCalled();
    expect(nodeSendToSession).not.toHaveBeenCalled();
    expect(persistGatewaySessionLifecycleEventMock).not.toHaveBeenCalled();
    expect(scheduleAutoTitleMock).not.toHaveBeenCalled();
  });

  it("persists nothing, wakes no lead, and emits no frames for a pre-compaction-check sub-run", async () => {
    const broadcast = vi.fn();
    const broadcastToConnIds = vi.fn();
    const nodeSendToSession = vi.fn();
    const sessionEventSubscribers = createSessionEventSubscriberRegistry();
    sessionEventSubscribers.subscribe("conn-operator");

    const handler = createAgentEventHandler({
      broadcast,
      broadcastToConnIds,
      nodeSendToSession,
      agentRunSeq: new Map<string, number>(),
      chatRunState: createChatRunState(),
      resolveSessionKeyForRun: () => undefined,
      clearAgentRunContext: vi.fn(),
      toolEventRecipients: createToolEventRecipientRegistry(),
      sessionEventSubscribers,
    });

    const checkRunId = "pre-compaction-check-cmp-1";
    registerAgentRunContext(checkRunId, {
      sessionKey: WORKER_KEY,
      isControlUiVisible: false,
      inputSystemEntry: {
        type: "pre-compaction-check",
        text: "Run pre-compaction pinned saves.",
        idempotencyKey: "pre-compaction-check:cmp-1",
      },
    });

    handler({
      runId: checkRunId,
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      sessionKey: WORKER_KEY,
      data: { phase: "start" },
    });
    handler({
      runId: checkRunId,
      seq: 2,
      stream: "tool",
      ts: Date.now(),
      sessionKey: WORKER_KEY,
      data: { phase: "start", name: "oc_subagents" },
    });
    handler({
      runId: checkRunId,
      seq: 3,
      stream: "assistant",
      ts: Date.now(),
      sessionKey: WORKER_KEY,
      data: { text: "Saved.", delta: "Saved." },
    });
    handler({
      runId: checkRunId,
      seq: 4,
      stream: "lifecycle",
      ts: Date.now(),
      sessionKey: WORKER_KEY,
      data: { phase: "end" },
    });
    await flushImmediate();

    expect(broadcast).not.toHaveBeenCalled();
    expect(broadcastToConnIds).not.toHaveBeenCalled();
    expect(nodeSendToSession).not.toHaveBeenCalled();
    expect(persistGatewaySessionLifecycleEventMock).not.toHaveBeenCalled();
    expect(scheduleAutoTitleMock).not.toHaveBeenCalled();
  });

  it("suppresses global lifecycle emissions when suppressLifecycleEvents is true", () => {
    const busEvents: unknown[] = [];
    const unsubscribe = onAgentEvent((evt) => {
      if (evt.runId === "run-check-suppressed") {
        busEvents.push(evt);
      }
    });
    const onAgentEventCb = vi.fn();
    const ctx = {
      params: {
        runId: "run-check-suppressed",
        sessionKey: WORKER_KEY,
        suppressLifecycleEvents: true,
        onAgentEvent: onAgentEventCb,
      },
      state: {
        blockState: { thinking: false, final: false, inlineCode: { inCode: false, fence: null } },
        pendingCompactionRetry: 0,
        pendingToolMediaUrls: [],
      },
      log: { debug: vi.fn(), warn: vi.fn() },
      flushBlockReplyBuffer: vi.fn(),
      emitBlockReply: vi.fn(),
      resolveCompactionRetry: vi.fn(),
      maybeResolveCompactionWait: vi.fn(),
    } as unknown as EmbeddedPiSubscribeContext;

    try {
      handleAgentStart(ctx);
      handleAgentEnd(ctx, { type: "agent_end", messages: [] });
      expect(busEvents).toEqual([]);
      expect(onAgentEventCb).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });
});
