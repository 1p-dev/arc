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

  private eventSubs = new Map<string, Set<(payload: unknown) => void>>();
  private statusSubs = new Set<(status: string, error?: string) => void>();

  request = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    switch (method) {
      case "chat.abort":
        return { ok: true, payload: { aborted: true } };
      case "chat.history":
        return { ok: true, payload: this.historyPayload };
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

  it("queues a follow-up during generation and flushes it after the run ends", async () => {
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

    expect(result.current.queuedCount).toBe(1);
    expect(result.current.queuedMessages).toHaveLength(1);
    expect(gateway.request).not.toHaveBeenCalledWith("chat.abort", expect.anything());
    expect(gateway.request).not.toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({ message: expect.stringContaining("follow up") }),
    );

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "end",
        runId: "run-1",
      });
    });

    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "agent",
        expect.objectContaining({ message: expect.stringContaining("follow up") }),
      );
    });

    expect(gateway.request).not.toHaveBeenCalledWith("chat.abort", expect.anything());
  });

  it("stops the active run and then sends the next queued message", async () => {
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

    expect(result.current.queuedCount).toBe(1);

    await act(async () => {
      await result.current.cancelRun();
    });

    await waitFor(() => {
      const methods = gateway.request.mock.calls.map(([method]) => method);
      expect(methods).toContain("chat.abort");
      expect(methods).toContain("agent");
    });

    const abortIndex = gateway.request.mock.calls.findIndex(([method]) => method === "chat.abort");
    const agentIndex = gateway.request.mock.calls.findIndex(
      ([method, params]) =>
        method === "agent" &&
        (params as { message?: string }).message?.includes("after stop"),
    );

    expect(abortIndex).toBeGreaterThanOrEqual(0);
    expect(agentIndex).toBeGreaterThan(abortIndex);
    expect(result.current.queuedCount).toBe(0);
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

  it("does not drain the next queued item when idle is reported during the initial send grace window", async () => {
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

    await new Promise((resolve) => setTimeout(resolve, 50));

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

    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "agent",
        expect.objectContaining({ message: expect.stringContaining("second") }),
      );
    });
  });
});
