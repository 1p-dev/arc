/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { useChatSync } from "@/hooks/useChatSync";

class MockGatewayClient {
  status = "connected";
  error = null;
  snapshot = null;
  serverInfo = null;
  features = null;
  historyPayload: Record<string, unknown> = {
    messages: [],
    status: null,
    activeRunId: null,
  };
  orchestrationEvents: Record<string, unknown>[] = [];
  historyPageGate: Promise<void> | null = null;

  private eventSubs = new Map<string, Set<(payload: unknown) => void>>();
  private statusSubs = new Set<(status: string, error?: string) => void>();
  private orchestrationCursor = 0;

  request = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    switch (method) {
      case "chat.abort":
        return { ok: true, payload: { aborted: true } };
      case "chat.history":
        return { ok: true, payload: this.historyPayload };
      // Production fetchHistory() (since the paged refactor) calls chat.history.page
      // for messages + chat.activity for run-state, and only falls back to the
      // legacy chat.history above when the paged call is NOT ok. Mock both off the
      // same historyPayload so tests that seed history/activity exercise the real
      // path instead of getting the empty default payload.
      case "chat.history.page":
        if (this.historyPageGate) await this.historyPageGate;
        return { ok: true, payload: { messages: (this.historyPayload.messages as unknown[]) ?? [] } };
      case "chat.activity":
        return {
          ok: true,
          payload: {
            status: this.historyPayload.status ?? null,
            activeRunId: this.historyPayload.activeRunId ?? null,
            queuedRunPending: this.historyPayload.queuedRunPending ?? false,
            autoContinuationPending: this.historyPayload.autoContinuationPending ?? null,
            sessionActivity: this.historyPayload.sessionActivity ?? null,
            providerOverride: this.historyPayload.providerOverride ?? null,
            modelOverride: this.historyPayload.modelOverride ?? null,
          },
        };
      case "orchestration.events.cursor":
        return { ok: true, payload: { cursor: this.orchestrationCursor } };
      case "orchestration.events.since": {
        const events = this.orchestrationEvents.splice(0).map((event) => ({
          seq: ++this.orchestrationCursor,
          scopeKey: "test",
          entityType: "session",
          createdAt: new Date().toISOString(),
          ...event,
        }));
        return { ok: true, payload: { events, nextCursor: this.orchestrationCursor } };
      }
      case "agent":
        return { ok: true, payload: { runId: "run-2" } };
      default:
        return { ok: true, payload: params };
    }
  });

  on(event: string, handler: (payload: unknown) => void) {
    let handlers = this.eventSubs.get(event);
    if (!handlers) {
      handlers = new Set();
      this.eventSubs.set(event, handlers);
    }
    handlers.add(handler);
    return () => {
      handlers?.delete(handler);
    };
  }

  onStatus(handler: (status: string, error?: string) => void) {
    this.statusSubs.add(handler);
    return () => {
      this.statusSubs.delete(handler);
    };
  }

  emitStatus(status: string, error?: string) {
    for (const handler of this.statusSubs) {
      handler(status, error);
    }
  }

  emit(event: string, payload: unknown) {
    const handlers = this.eventSubs.get(event);
    if (!handlers) return;
    for (const handler of handlers) {
      handler(payload);
    }
  }
}

function createWrapper(gateway: MockGatewayClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <GatewayContext.Provider value={gateway as never}>
        {children}
      </GatewayContext.Provider>
    );
  };
}

describe("useChatSync", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("steers a follow-up during generation into the running turn and clears it on drain", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-1";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "start",
        runId: "run-1",
      });
    });

    expect(result.current.isRunning).toBe(true);

    await act(async () => {
      await result.current.sendMessage("follow up");
    });

    // Mid-run the message is steered into the RUNNING turn via chat.send --
    // never a fresh `agent` run -- and the row stays visible as delivering
    // until the gateway confirms the drain.
    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "chat.send",
        expect.objectContaining({ message: expect.stringContaining("follow up") }),
      );
    });
    expect(result.current.queuedCount).toBe(1);
    expect(result.current.queuedMessages[0]?.status).toBe("delivering");
    expect(gateway.request).not.toHaveBeenCalledWith("chat.abort", expect.anything());
    expect(gateway.request).not.toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({ message: expect.stringContaining("follow up") }),
    );

    // The gateway's "steered" event (runId = the send's idempotencyKey)
    // clears the queued row: pi drained the message into the run.
    const sendCall = gateway.request.mock.calls.find(([method]) => method === "chat.send");
    const idempotencyKey = (sendCall?.[1] as { idempotencyKey?: string } | undefined)
      ?.idempotencyKey;
    expect(idempotencyKey).toBeTruthy();
    act(() => {
      gateway.emit("chat", { runId: idempotencyKey, sessionKey, state: "steered" });
    });

    await waitFor(() => {
      expect(result.current.queuedCount).toBe(0);
    });
    expect(gateway.request).not.toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({ message: expect.stringContaining("follow up") }),
    );
  });

  it("steers during the run; a stop hands the delivering message to the gateway requeue", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-2";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "start",
        runId: "run-1",
      });
    });

    await act(async () => {
      await result.current.sendMessage("after stop");
    });

    // The mid-run send is steered into the running turn immediately.
    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "chat.send",
        expect.objectContaining({ message: expect.stringContaining("after stop") }),
      );
    });
    expect(result.current.queuedCount).toBe(1);
    expect(result.current.queuedMessages[0]?.status).toBe("delivering");

    await act(async () => {
      await result.current.cancelRun();
    });

    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith("chat.abort", expect.anything());
    });

    // The aborted run never drained the steer -- the GATEWAY requeues it as a
    // followup turn (onLost); the client must not re-send it as a fresh
    // `agent` run (that would double-deliver).
    await waitFor(() => {
      expect(result.current.queuedCount).toBe(0);
    });
    expect(gateway.request).not.toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({ message: expect.stringContaining("after stop") }),
    );
  });

  it("holds queued messages while paused and sends them when resumed", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-3";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      result.current.pauseQueue();
    });

    expect(result.current.isQueuePaused).toBe(true);

    await act(async () => {
      await result.current.sendMessage("send later");
    });

    expect(result.current.queuedCount).toBe(1);
    expect(gateway.request).not.toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({ message: expect.stringContaining("send later") }),
    );

    act(() => {
      result.current.resumeQueue();
    });

    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "agent",
        expect.objectContaining({ message: expect.stringContaining("send later") }),
      );
    });

    expect(result.current.isQueuePaused).toBe(false);
    expect(result.current.queuedCount).toBe(0);
  });

  it("reorders queued messages before resuming", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-4";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      result.current.pauseQueue();
    });

    await act(async () => {
      await result.current.sendMessage("first");
      await result.current.sendMessage("second");
    });

    const [firstQueued, secondQueued] = result.current.queuedMessages;
    expect(firstQueued).toBeDefined();
    expect(secondQueued).toBeDefined();

    act(() => {
      result.current.moveQueuedMessage(secondQueued!.id, firstQueued!.id);
      result.current.resumeQueue();
    });

    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "agent",
        expect.objectContaining({ message: expect.stringContaining("second") }),
      );
    });
  });

  it("restores queued messages from local storage after remount", async () => {
    const sessionKey = "agent:test:aa:session-5";
    const firstGateway = new MockGatewayClient();
    const firstRender = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(firstGateway) },
    );

    act(() => {
      firstRender.result.current.pauseQueue();
    });

    await act(async () => {
      await firstRender.result.current.sendMessage("persist me");
    });

    expect(firstRender.result.current.queuedCount).toBe(1);
    firstRender.unmount();

    const secondGateway = new MockGatewayClient();
    const secondRender = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(secondGateway) },
    );

    expect(secondRender.result.current.queuedCount).toBe(1);
    expect(secondRender.result.current.isQueuePaused).toBe(true);

    act(() => {
      secondRender.result.current.resumeQueue();
    });

    await waitFor(() => {
      expect(secondGateway.request).toHaveBeenCalledWith(
        "agent",
        expect.objectContaining({ message: expect.stringContaining("persist me") }),
      );
    });
  });

  it("keeps the thread active after tools_load while the automatic continuation is pending", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-tools-load";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-load",
        stream: "lifecycle",
        data: { phase: "start" },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: "run-load",
        stream: "tool",
        data: { phase: "start", name: "tools_load", toolCallId: "tool-load-1" },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: "run-load",
        stream: "tool",
        data: {
          phase: "end",
          name: "tools_load",
          toolCallId: "tool-load-1",
          result: { status: "ok", autoBump: { scheduled: true } },
        },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: "run-load",
        stream: "lifecycle",
        data: { phase: "end" },
      });
    });

    await waitFor(() => {
      expect(result.current.isRunning).toBe(true);
    });

    await act(async () => {
      await result.current.sendMessage("do this after continuation");
    });

    expect(result.current.queuedCount).toBe(1);
    expect(gateway.request).not.toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({ message: expect.stringContaining("do this after continuation") }),
    );

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "start",
        runId: "run-continuation",
      });
    });

    expect(result.current.isRunning).toBe(true);

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "end",
        runId: "run-continuation",
      });
    });

    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "agent",
        expect.objectContaining({ message: expect.stringContaining("do this after continuation") }),
      );
    });
  });

  // Regression (2026-07-10, runId c872180e...): an attempt-level failover error
  // is tagged fallbackPending by the gateway -- the model-fallback loop retries
  // under the SAME runId. The UI used to treat it as terminal, painting a false
  // error card and stopping the spinner between attempts.
  describe("fallbackPending attempt-level errors", () => {
    it("keeps the run active and injects no error card", async () => {
      const gateway = new MockGatewayClient();
      const sessionKey = "agent:test:aa:session-fallback-pending";
      const { result } = renderHook(
        () => useChatSync(sessionKey, { agentId: "test" }),
        { wrapper: createWrapper(gateway) },
      );

      act(() => {
        gateway.emit("agent", {
          sessionKey,
          runId: "run-fp",
          stream: "lifecycle",
          data: { phase: "start" },
        });
      });
      await waitFor(() => {
        expect(result.current.isRunning).toBe(true);
      });

      // Attempt 1 fails post-prompt; a configured fallback retries next.
      act(() => {
        gateway.emit("agent", {
          sessionKey,
          runId: "run-fp",
          stream: "lifecycle",
          data: {
            phase: "error",
            error: '403 "The model grok-4.5 is not available in your region."',
            fallbackPending: true,
          },
        });
      });

      expect(result.current.isRunning).toBe(true);
      expect(
        result.current.messages.some((m) =>
          JSON.stringify(m.content ?? "").includes("not available in your region"),
        ),
      ).toBe(false);

      // The fallback candidate re-starts under the same runId and ends cleanly.
      act(() => {
        gateway.emit("agent", {
          sessionKey,
          runId: "run-fp",
          stream: "lifecycle",
          data: { phase: "start" },
        });
        gateway.emit("agent", {
          sessionKey,
          runId: "run-fp",
          stream: "lifecycle",
          data: { phase: "end" },
        });
      });
      await waitFor(() => {
        expect(result.current.isRunning).toBe(false);
      });
    });

    it("still finalizes on the run-level error, which carries no tag", async () => {
      const gateway = new MockGatewayClient();
      const sessionKey = "agent:test:aa:session-fallback-final-error";
      const { result } = renderHook(
        () => useChatSync(sessionKey, { agentId: "test" }),
        { wrapper: createWrapper(gateway) },
      );

      act(() => {
        gateway.emit("agent", {
          sessionKey,
          runId: "run-final",
          stream: "lifecycle",
          data: { phase: "start" },
        });
      });
      await waitFor(() => {
        expect(result.current.isRunning).toBe(true);
      });

      act(() => {
        gateway.emit("agent", {
          sessionKey,
          runId: "run-final",
          stream: "lifecycle",
          data: {
            phase: "error",
            error: "All models failed (2): xai/grok-4.5: 403 (model_not_found) | openai/gpt-5.2: rate limited (rate_limit)",
          },
        });
      });

      await waitFor(() => {
        expect(result.current.isRunning).toBe(false);
      });
      await waitFor(() => {
        expect(
          result.current.messages.some((m) =>
            JSON.stringify(m.content ?? "").includes("All models failed (2)"),
          ),
        ).toBe(true);
      });
    });
  });

  it("adopts pending auto-continuation from chat history after a reload", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-tools-load-reload";
    gateway.historyPayload = {
      messages: [],
      status: null,
      activeRunId: null,
      autoContinuationPending: {
        kind: "tools_load",
        scheduledAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      },
    };

    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await waitFor(() => {
      expect(result.current.isRunning).toBe(true);
    });

    await act(async () => {
      await result.current.sendMessage("queued during reload gap");
    });

    expect(result.current.queuedCount).toBe(1);
    expect(gateway.request).not.toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({ message: expect.stringContaining("queued during reload gap") }),
    );

    gateway.historyPayload = { messages: [], status: null, activeRunId: null };
    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "start",
        runId: "run-continuation",
      });
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "end",
        runId: "run-continuation",
      });
    });

    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "agent",
        expect.objectContaining({ message: expect.stringContaining("queued during reload gap") }),
      );
    });
  });

  it("adopts queued same-session work from chat history after a reload", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-queued-reload";
    gateway.historyPayload = {
      messages: [],
      status: "running",
      activeRunId: null,
      queuedRunPending: true,
    };

    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await waitFor(() => {
      expect(result.current.isRunning).toBe(true);
    });

    await act(async () => {
      await result.current.sendMessage("hold until queued run starts");
    });

    expect(result.current.queuedCount).toBe(1);
    expect(gateway.request).not.toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({ message: expect.stringContaining("hold until queued run starts") }),
    );
  });

  it("adopts tool continuation from sessionActivity after a reload", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-activity-continuation";
    gateway.historyPayload = {
      messages: [],
      status: null,
      activeRunId: null,
      sessionActivity: {
        state: "tool_continuation",
        active: true,
        awaitingUser: false,
        autoContinuationPending: {
          kind: "tools_load",
          scheduledAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        },
      },
    };

    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await waitFor(() => {
      expect(result.current.isRunning).toBe(true);
    });

    await act(async () => {
      await result.current.sendMessage("hold behind activity");
    });

    expect(result.current.queuedCount).toBe(1);
    expect(gateway.request).not.toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({ message: expect.stringContaining("hold behind activity") }),
    );
  });

  it("clears a stale spinner when sessionActivity reports waiting for the user", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-activity-waiting";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-waiting",
        stream: "lifecycle",
        data: { phase: "start" },
      });
    });
    expect(result.current.isRunning).toBe(true);

    gateway.historyPayload = {
      messages: [],
      status: "running",
      activeRunId: null,
      sessionActivity: {
        state: "waiting_for_user",
        active: false,
        awaitingUser: true,
        prompt: {
          toolName: "user_prompt",
          toolCallId: "tool-prompt",
          promptId: "prompt-1",
          status: "waiting",
        },
      },
    };

    act(() => {
      gateway.emitStatus("connected");
    });

    await waitFor(() => {
      expect(result.current.isRunning).toBe(false);
    });
  });

  it("uses chat history to recover tools_load continuation state when websocket lifecycle blips", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-tools-load-history";
    const toolsLoadResult = JSON.stringify({
      status: "ok",
      loaded: ["web_search"],
      autoBump: { scheduled: true, remaining: 4 },
    });

    const baseMessages = [
      {
        role: "user",
        content: [{ type: "text", text: "weather in malta" }],
        timestamp: Date.now(),
        __openclaw: { id: "u1", seq: 1 },
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Let me check." },
          {
            type: "toolCall",
            id: "tool-load-1",
            name: "tools_load",
            arguments: { tools: ["web_search"] },
          },
        ],
        timestamp: Date.now(),
        __openclaw: { id: "a1", seq: 2 },
      },
      {
        role: "toolResult",
        toolCallId: "tool-load-1",
        toolName: "tools_load",
        content: [{ type: "text", text: toolsLoadResult }],
        isError: false,
        timestamp: Date.now(),
        __openclaw: { id: "t1", seq: 3 },
      },
    ];

    gateway.historyPayload = {
      messages: baseMessages,
      status: null,
      activeRunId: null,
      autoContinuationPending: null,
    };

    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-load",
        stream: "lifecycle",
        data: { phase: "start" },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: "run-load",
        stream: "tool",
        data: { phase: "start", name: "tools_load", toolCallId: "tool-load-1" },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: "run-load",
        stream: "lifecycle",
        data: { phase: "end" },
      });
    });

    await waitFor(() => {
      expect(result.current.isRunning).toBe(true);
    });

    gateway.historyPayload = {
      messages: [
        ...baseMessages,
        {
          role: "user",
          content: [{ type: "text", text: "[[oc:tools-loaded]] {\"tools\":[\"web_search\"],\"bumpsRemaining\":4}" }],
          timestamp: Date.now(),
          __openclaw: { id: "u2", seq: 4 },
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "It is warm and sunny in Malta." }],
          timestamp: Date.now(),
          __openclaw: { id: "a2", seq: 5 },
        },
      ],
      status: null,
      activeRunId: null,
      autoContinuationPending: null,
    };

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "end",
        runId: "run-continuation",
      });
    });

    await waitFor(() => {
      expect(result.current.isRunning).toBe(false);
      expect(JSON.stringify(result.current.messages)).toContain("warm and sunny");
    });
  });

  it("clears stale running state when refreshed history has the final assistant reply", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-final-history";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-final",
        stream: "lifecycle",
        data: { phase: "start" },
      });
    });
    expect(result.current.isRunning).toBe(true);

    gateway.historyPayload = {
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "search cars" }],
          timestamp: Date.now(),
          __openclaw: { id: "u1", seq: 1 },
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "Search finished." }],
          timestamp: Date.now(),
          __openclaw: { id: "a1", seq: 2 },
        },
      ],
      status: null,
      activeRunId: null,
    };

    act(() => {
      gateway.emitStatus("connected");
    });

    await waitFor(() => {
      expect(result.current.isRunning).toBe(false);
      expect(JSON.stringify(result.current.messages)).toContain("Search finished");
    });
  });

  it("reconciles transcript append events while a run still appears active", async () => {
    vi.useFakeTimers();
    try {
      const gateway = new MockGatewayClient();
      const sessionKey = "agent:test:aa:session-append-reconcile";
      const { result } = renderHook(
        () => useChatSync(sessionKey, { agentId: "test" }),
        { wrapper: createWrapper(gateway) },
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      act(() => {
        gateway.emit("agent", {
          sessionKey,
          runId: "run-append",
          stream: "lifecycle",
          data: { phase: "start" },
        });
      });
      expect(result.current.isRunning).toBe(true);

      gateway.historyPayload = {
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "search cars" }],
            timestamp: Date.now(),
            __openclaw: { id: "u1", seq: 1 },
          },
          {
            role: "assistant",
            content: [{ type: "text", text: "Search finished after append." }],
            timestamp: Date.now(),
            __openclaw: { id: "a1", seq: 2 },
          },
        ],
        status: null,
        activeRunId: null,
      };
      gateway.orchestrationEvents.push({
        type: "session_index.updated",
        entityId: sessionKey,
        payload: { action: "append_message" },
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      expect(result.current.isRunning).toBe(true);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(700);
      });

      expect(result.current.isRunning).toBe(false);
      expect(JSON.stringify(result.current.messages)).toContain("Search finished after append");
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders an accepted outgoing card, then receives the reply as an ordinary queued turn", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:main:aa:live-team-chat";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "main" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    const teamChat = {
      threadId: "thread-live",
      fromAgentId: "main",
      fromSessionKey: sessionKey,
      toAgentId: "researcher",
      toSessionKey: "agent:researcher:subagent:a2a-thread-live",
      deliveryMode: "wake",
      direction: "outgoing",
      runId: "target-run",
    };

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "source-run",
        stream: "lifecycle",
        data: { phase: "start" },
      });
      gateway.emit("session.tool", {
        sessionKey,
        runId: "source-run",
        stream: "tool",
        data: {
          phase: "result",
          name: "agent_chat",
          toolCallId: "call-live",
          teamChatMessages: [{ message: "Can you check this?", teamChat }],
        },
      });
      // Initiating clients receive the same frame on `agent`; the duplicate
      // must not add a second outgoing card.
      gateway.emit("agent", {
        sessionKey,
        runId: "source-run",
        stream: "tool",
        data: {
          phase: "result",
          name: "agent_chat",
          toolCallId: "call-live",
          teamChatMessages: [{ message: "Can you check this?", teamChat }],
        },
      });
    });

    expect(result.current.isRunning).toBe(true);
    expect(result.current.messages.filter((message) => message.teamChat)).toMatchObject([
      {
        content: "Can you check this?",
        messageId: "live-team-chat:call-live:0",
        teamChat: { direction: "outgoing", runId: "target-run" },
      },
    ]);

    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "durable-outgoing",
        messageSeq: 8,
        message: {
          role: "user",
          content: "Can you check this?",
          timestamp: Date.now(),
          teamChat,
          __openclaw: { id: "durable-outgoing", seq: 8 },
        },
      });
    });

    expect(result.current.messages.filter((message) => message.teamChat)).toMatchObject([
      {
        content: "Can you check this?",
        messageId: "durable-outgoing",
        transcriptSeqs: [8],
      },
    ]);

    const incomingTeamChat = {
      ...teamChat,
      fromAgentId: "researcher",
      fromSessionKey: teamChat.toSessionKey,
      toAgentId: "main",
      toSessionKey: sessionKey,
      direction: "incoming",
    };
    const durableIncoming = {
      role: "user",
      content: "I checked it.",
      timestamp: Date.now(),
      teamChat: incomingTeamChat,
      __openclaw: { id: "durable-incoming", seq: 9 },
    };
    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "durable-incoming",
        messageSeq: 9,
        message: durableIncoming,
      });
    });
    expect(result.current.messages.filter((message) => message.teamChat)).toMatchObject([
      { messageId: "durable-outgoing", teamChat: { direction: "outgoing" } },
      {
        content: "I checked it.",
        messageId: "durable-incoming",
        teamChat: { direction: "incoming", runId: "target-run" },
      },
    ]);
    gateway.historyPayload = {
      messages: [
        {
          role: "user",
          content: "Can you check this?",
          timestamp: Date.now(),
          teamChat,
          __openclaw: { id: "durable-outgoing", seq: 8 },
        },
        durableIncoming,
      ],
      status: null,
      activeRunId: null,
    };
    let releaseHistory: (() => void) | undefined;
    gateway.historyPageGate = new Promise<void>((resolve) => {
      releaseHistory = resolve;
    });
    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "source-run",
        stream: "lifecycle",
        data: { phase: "end" },
      });
    });

    // The terminal refresh is still in flight; the incoming preview must stay
    // visible rather than blinking out until history catches up.
    expect(result.current.messages.filter((message) => message.teamChat)).toHaveLength(2);
    await act(async () => {
      releaseHistory?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    gateway.historyPageGate = null;
    await waitFor(() => {
      const cards = result.current.messages.filter((message) => message.teamChat);
      expect(cards).toHaveLength(2);
      expect(cards.map((message) => message.messageId)).toEqual([
        "durable-outgoing",
        "durable-incoming",
      ]);
    });
  });

  it("retires a live preview whose durable push arrived with drifted text", async () => {
    // The durable row's text can drift from the tool descriptor's (asymmetric
    // client-side transforms, e.g. attachment-manifest stripping on one path).
    // Preview and durable share their assistant-ui id via the exchange tuple,
    // so a missed retirement here renders duplicate cards (and used to crash
    // assistant-ui outright with a duplicate id).
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:main:aa:drifted-push";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "main" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    const teamChat = {
      threadId: "thread-drift",
      fromAgentId: "main",
      fromSessionKey: sessionKey,
      toAgentId: "researcher",
      toSessionKey: "agent:researcher:subagent:a2a-thread-drift",
      deliveryMode: "wake",
      direction: "outgoing",
      runId: "drift-run",
    };
    act(() => {
      gateway.emit("session.tool", {
        sessionKey,
        runId: "source-run",
        stream: "tool",
        data: {
          phase: "result",
          name: "agent_chat",
          toolCallId: "call-drift",
          teamChatMessages: [{ message: "Can you check this?", teamChat }],
        },
      });
    });
    expect(result.current.messages.filter((message) => message.teamChat)).toMatchObject([
      { messageId: "live-team-chat:call-drift:0" },
    ]);

    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "durable-drift",
        messageSeq: 8,
        message: {
          role: "user",
          content: "Can you check this? (drifted by a client-side transform)",
          timestamp: Date.now(),
          teamChat,
          __openclaw: { id: "durable-drift", seq: 8 },
        },
      });
    });

    const cards = result.current.messages.filter((message) => message.teamChat);
    expect(cards).toMatchObject([
      {
        content: "Can you check this? (drifted by a client-side transform)",
        messageId: "durable-drift",
      },
    ]);
  });

  it("retires a live preview whose durable row arrives with drifted text via a history fetch", async () => {
    // Same drift as above, but the durable row lands through a (non-terminal)
    // reconnect fetch instead of a session.message push -- exercising the
    // fetch-side retirement loop.
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:main:aa:drifted-fetch";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "main" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    const teamChat = {
      threadId: "thread-drift-fetch",
      fromAgentId: "main",
      fromSessionKey: sessionKey,
      toAgentId: "researcher",
      toSessionKey: "agent:researcher:subagent:a2a-thread-drift-fetch",
      deliveryMode: "wake",
      direction: "outgoing",
      runId: "drift-fetch-run",
    };
    act(() => {
      gateway.emit("session.tool", {
        sessionKey,
        runId: "source-run",
        stream: "tool",
        data: {
          phase: "result",
          name: "agent_chat",
          toolCallId: "call-drift-fetch",
          teamChatMessages: [{ message: "Can you check this?", teamChat }],
        },
      });
    });
    expect(result.current.messages.filter((message) => message.teamChat)).toMatchObject([
      { messageId: "live-team-chat:call-drift-fetch:0" },
    ]);

    gateway.historyPayload = {
      messages: [
        {
          role: "user",
          content: "Can you check this? (drifted by a client-side transform)",
          timestamp: Date.now(),
          teamChat,
          __openclaw: { id: "durable-drift-fetch", seq: 4 },
        },
      ],
      status: null,
      activeRunId: null,
    };
    act(() => {
      gateway.emitStatus("connected");
    });

    await waitFor(() => {
      const cards = result.current.messages.filter((message) => message.teamChat);
      expect(cards).toMatchObject([
        {
          content: "Can you check this? (drifted by a client-side transform)",
          messageId: "durable-drift-fetch",
        },
      ]);
    });
  });

  it("keeps pushed team-chat rows through a stale fetch and deduplicates the history echo", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:main:aa:pushed-team-chat";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "main" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    let releaseHistory: (() => void) | undefined;
    gateway.historyPageGate = new Promise<void>((resolve) => {
      releaseHistory = resolve;
    });
    act(() => {
      gateway.emitStatus("connected");
    });

    const durableMessage = {
      role: "user",
      content: "Here is the reply.",
      timestamp: Date.now(),
      teamChat: {
        threadId: "thread-pushed",
        fromAgentId: "researcher",
        fromSessionKey: "agent:researcher:subagent:a2a-thread-pushed",
        toAgentId: "main",
        toSessionKey: sessionKey,
        deliveryMode: "wake",
        direction: "incoming",
        runId: "reply-run",
      },
      __openclaw: { id: "durable-incoming", seq: 12 },
    };
    act(() => {
      gateway.emit("session.message", { sessionKey, message: durableMessage });
      gateway.emit("session.message", { sessionKey, message: durableMessage });
      gateway.emit("session.message", {
        sessionKey: "agent:other:main",
        message: { ...durableMessage, __openclaw: { id: "wrong-session", seq: 1 } },
      });
      gateway.emit("session.message", {
        sessionKey,
        message: {
          role: "assistant",
          content: "ordinary transcript append",
          __openclaw: { id: "ordinary", seq: 13 },
        },
      });
    });
    expect(result.current.messages.filter((message) => message.teamChat)).toHaveLength(1);

    await act(async () => {
      releaseHistory?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.messages.filter((message) => message.teamChat)).toHaveLength(1);

    const pageCallsBeforeAuthoritativeRemoval = gateway.request.mock.calls
      .filter(([method]) => method === "chat.history.page").length;
    act(() => {
      gateway.emitStatus("connected");
    });
    await waitFor(() => {
      const pageCalls = gateway.request.mock.calls
        .filter(([method]) => method === "chat.history.page").length;
      expect(pageCalls).toBeGreaterThan(pageCallsBeforeAuthoritativeRemoval);
      expect(result.current.messages.filter((message) => message.teamChat)).toHaveLength(0);
    });

    act(() => {
      gateway.emit("session.message", { sessionKey, message: durableMessage });
    });
    expect(result.current.messages.filter((message) => message.teamChat)).toHaveLength(1);

    gateway.historyPageGate = null;
    gateway.historyPayload = { messages: [durableMessage], status: null, activeRunId: null };
    act(() => {
      gateway.emitStatus("connected");
    });
    await waitFor(() => {
      expect(result.current.messages.filter((message) => message.teamChat)).toHaveLength(1);
      expect(result.current.messages.find((message) => message.teamChat)?.messageId)
        .toBe("durable-incoming");
    });
  });

  it("stops processing instantly when the gateway broadcasts an abort", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-abort";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    // A run is live (adopted via the agent lifecycle:start path).
    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-1",
        stream: "lifecycle",
        data: { phase: "start" },
      });
    });
    expect(result.current.isRunning).toBe(true);

    // The gateway aborts the run (user Stop elsewhere, or a gateway-initiated
    // stop) and broadcasts it on the "chat" channel with a reason. The spinner
    // must drop immediately, without waiting for a lifecycle:end.
    act(() => {
      gateway.emit("chat", {
        sessionKey,
        runId: "run-1",
        state: "aborted",
        abortReason: "candidate_timeout",
      });
    });

    await waitFor(() => {
      expect(result.current.isRunning).toBe(false);
    });
  });

  it("ignores an abort broadcast for a different run", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-abort-other";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-active",
        stream: "lifecycle",
        data: { phase: "start" },
      });
    });
    expect(result.current.isRunning).toBe(true);

    // Abort for a stale/unrelated run id must not tear down the live run.
    act(() => {
      gateway.emit("chat", {
        sessionKey,
        runId: "run-stale",
        state: "aborted",
        abortReason: "user_stop",
      });
    });

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(result.current.isRunning).toBe(true);
  });

  it("steers the next queued item mid-run instead of draining it as a new turn", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-6";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      result.current.pauseQueue();
    });

    await act(async () => {
      await result.current.sendMessage("first");
      await result.current.sendMessage("second");
    });

    act(() => {
      result.current.resumeQueue();
    });

    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "agent",
        expect.objectContaining({ message: expect.stringContaining("first") }),
      );
    });

    act(() => {
      gateway.emitStatus("connected");
    });

    // "second" must never start a fresh `agent` run while "first"'s run is
    // live -- it is steered into that run via chat.send instead.
    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "chat.send",
        expect.objectContaining({ message: expect.stringContaining("second") }),
      );
    });
    expect(gateway.request).not.toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({ message: expect.stringContaining("second") }),
    );

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "end",
        runId: "run-2",
      });
    });

    // At run end the delivering row is server-owned (drained or requeued as a
    // followup); the client must not re-send it.
    await waitFor(() => {
      expect(result.current.queuedCount).toBe(0);
    });
    expect(gateway.request).not.toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({ message: expect.stringContaining("second") }),
    );
  });

  it("fires onToolComplete for a tool whose result arrives without a start event", async () => {
    // Regression: a preview_url completing in a resumed/post-yield run can have
    // its "start" event missed (arrives before adoption or out of order). The
    // handler used to require the recorded start (`existing`) and silently drop
    // the completion, so the preview pane never switched to the new mount. The
    // completion must still fire; the gateway omits args on "result", so the
    // consumer recovers the url from the result.
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-preview-no-start";
    const completed: Array<{ toolName: string; result?: unknown; args?: Record<string, unknown> }> = [];

    renderHook(
      () =>
        useChatSync(sessionKey, {
          agentId: "test",
          onToolComplete: (info) => {
            completed.push({ toolName: info.toolName, result: info.result, args: info.args });
          },
        }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-resumed",
        stream: "lifecycle",
        data: { phase: "start" },
      });
      // NOTE: no tool "start" event for preview_url -- only the result.
      gateway.emit("agent", {
        sessionKey,
        runId: "run-resumed",
        stream: "tool",
        data: {
          phase: "result",
          name: "preview_url",
          toolCallId: "preview-1",
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  action: "preview_url",
                  url: "https://example.test/__files__/abc/",
                  embeddable: true,
                }),
              },
            ],
          },
        },
      });
    });

    await waitFor(() => {
      expect(completed.some((c) => c.toolName === "preview_url")).toBe(true);
    });
    const event = completed.find((c) => c.toolName === "preview_url");
    // The url is recoverable from the result even though args is absent.
    const text = (event?.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text;
    expect(text).toContain("https://example.test/__files__/abc/");
  });

  it("propagates isError from the tool result event to onToolComplete", async () => {
    // Regression: the gateway emits `isError` on the result event (never
    // `error`), so reading `p.data.error` made every errored tool look like a
    // success and the preview's `if (info.isError) return` guard never tripped.
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-tool-error";
    const completed: Array<{ toolName: string; isError?: boolean }> = [];

    renderHook(
      () =>
        useChatSync(sessionKey, {
          agentId: "test",
          onToolComplete: (info) => completed.push({ toolName: info.toolName, isError: info.isError }),
        }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("agent", { sessionKey, runId: "run-err", stream: "lifecycle", data: { phase: "start" } });
      gateway.emit("agent", {
        sessionKey,
        runId: "run-err",
        stream: "tool",
        data: { phase: "start", name: "preview_url", toolCallId: "pv-1" },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: "run-err",
        stream: "tool",
        data: {
          phase: "result",
          name: "preview_url",
          toolCallId: "pv-1",
          isError: true,
          result: { content: [{ type: "text", text: "boom" }] },
        },
      });
    });

    await waitFor(() => {
      expect(completed.some((c) => c.toolName === "preview_url")).toBe(true);
    });
    expect(completed.find((c) => c.toolName === "preview_url")?.isError).toBe(true);
  });

  // #119: a message queued in one chat must never be delivered to another chat
  // the user switches to. PendingSend now carries its ORIGIN sessionKey; every
  // flush path sends to that key or re-homes the item to its origin's stored
  // queue, and the persist effect never writes one session's queue under
  // another session's storage key.
  describe("queued sends stay bound to their origin chat (#119)", () => {
    const storageKeyFor = (sessionKey: string) => `agency-agent:chat-queue:${sessionKey}`;

    it("does not deliver a queued message to a different chat after switching, and flushes it on return to the origin", async () => {
      const gateway = new MockGatewayClient();
      const chatA = "agent:test:aa:origin-chat-a";
      const chatB = "agent:test:aa:other-chat-b";

      const { result, rerender } = renderHook(
        ({ sessionKey }: { sessionKey: string }) => useChatSync(sessionKey, { agentId: "test" }),
        { wrapper: createWrapper(gateway), initialProps: { sessionKey: chatA } },
      );

      // Chat A is not ready (queue paused), so the send queues.
      act(() => {
        result.current.pauseQueue();
      });
      await act(async () => {
        await result.current.sendMessage("bound to chat A");
      });
      expect(result.current.queuedCount).toBe(1);

      // Switch to chat B (same hook instance -- the mid-send chat-switch shape).
      rerender({ sessionKey: chatB });

      // Give any (buggy) flush a chance to fire.
      await new Promise((resolve) => setTimeout(resolve, 50));

      // The queued message must not have been sent anywhere -- and in
      // particular never with chat B's session key.
      const agentCalls = gateway.request.mock.calls.filter(([method]) => method === "agent");
      expect(
        agentCalls.some(([, params]) =>
          (params as { message?: string }).message?.includes("bound to chat A"),
        ),
      ).toBe(false);

      // Storage stays partitioned: the message is durable under chat A's key
      // and must never appear under chat B's (the poisoned-persist regression).
      expect(window.localStorage.getItem(storageKeyFor(chatA)) ?? "").toContain("bound to chat A");
      expect(window.localStorage.getItem(storageKeyFor(chatB)) ?? "").not.toContain("bound to chat A");

      // Return to chat A: the queue restores (still paused) and flushes on
      // resume -- to chat A.
      rerender({ sessionKey: chatA });
      await waitFor(() => {
        expect(result.current.queuedCount).toBe(1);
      });
      act(() => {
        result.current.resumeQueue();
      });

      await waitFor(() => {
        expect(gateway.request).toHaveBeenCalledWith(
          "agent",
          expect.objectContaining({
            sessionKey: chatA,
            message: expect.stringContaining("bound to chat A"),
          }),
        );
      });

      // And never to chat B.
      const deliveries = gateway.request.mock.calls.filter(
        ([method, params]) =>
          method === "agent" &&
          (params as { message?: string }).message?.includes("bound to chat A"),
      );
      expect(deliveries).toHaveLength(1);
      expect((deliveries[0]![1] as { sessionKey?: string }).sessionKey).toBe(chatA);
    });

    it("keeps a message queued behind a running turn bound to its origin across a switch", async () => {
      const gateway = new MockGatewayClient();
      const chatA = "agent:test:aa:running-chat-a";
      const chatB = "agent:test:aa:ready-chat-b";

      const { result, rerender } = renderHook(
        ({ sessionKey }: { sessionKey: string }) => useChatSync(sessionKey, { agentId: "test" }),
        { wrapper: createWrapper(gateway), initialProps: { sessionKey: chatA } },
      );

      // Chat A has a live run, so the send queues behind it.
      act(() => {
        gateway.emit("sessions.changed", { sessionKey: chatA, phase: "start", runId: "run-a" });
      });
      expect(result.current.isRunning).toBe(true);
      await act(async () => {
        await result.current.sendMessage("queued behind run in A");
      });
      expect(result.current.queuedCount).toBe(1);

      // Switch to idle chat B; the queue pump becomes unblocked there. The
      // queued message must not follow.
      rerender({ sessionKey: chatB });
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(
        gateway.request.mock.calls.some(
          ([method, params]) =>
            method === "agent" &&
            (params as { message?: string }).message?.includes("queued behind run in A"),
        ),
      ).toBe(false);
      expect(window.localStorage.getItem(storageKeyFor(chatB)) ?? "").not.toContain(
        "queued behind run in A",
      );
      expect(window.localStorage.getItem(storageKeyFor(chatA)) ?? "").toContain(
        "queued behind run in A",
      );
    });

    it("never writes one chat's queue under another chat's storage key, even transiently", async () => {
      // The production leak's first hop: on the chat-switch render the persist
      // effect used to run with the PREVIOUS chat's pendingSends state and
      // write them under the NEW chat's storage key. The poisoned entry was
      // cleaned up a render later in the happy path, but a remount landing in
      // that window (the frozen-runtime-key release) restored and pumped it
      // into the wrong chat. Spy on setItem to catch the transient write that
      // a final-state assertion cannot see.
      const gateway = new MockGatewayClient();
      const chatA = "agent:test:aa:persist-chat-a";
      const chatB = "agent:test:aa:persist-chat-b";
      const setItemSpy = vi.spyOn(Storage.prototype, "setItem");

      try {
        const { result, rerender } = renderHook(
          ({ sessionKey }: { sessionKey: string }) => useChatSync(sessionKey, { agentId: "test" }),
          { wrapper: createWrapper(gateway), initialProps: { sessionKey: chatA } },
        );

        act(() => {
          gateway.emit("sessions.changed", { sessionKey: chatA, phase: "start", runId: "run-a" });
        });
        await act(async () => {
          await result.current.sendMessage("private to A");
        });
        expect(result.current.queuedCount).toBe(1);

        rerender({ sessionKey: chatB });
        await new Promise((resolve) => setTimeout(resolve, 20));

        const poisonedWrites = setItemSpy.mock.calls.filter(
          ([key, value]) => key === storageKeyFor(chatB) && String(value).includes("private to A"),
        );
        expect(poisonedWrites).toHaveLength(0);
      } finally {
        setItemSpy.mockRestore();
      }
    });
  });
});
