/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GatewayContext } from "@/gateway/store";
import { useActiveAgentConversations } from "@/hooks/useActiveAgentConversations";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

type PreviewItem = { role: string; text: string };

class MockGatewayClient {
  private previewItems: PreviewItem[];

  constructor(previewItems: PreviewItem[] = [{ role: "user", text: "Please prepare the launch plan" }]) {
    this.previewItems = previewItems;
  }

  status = "connected";
  error = null;
  snapshot = null;
  serverInfo = null;
  features = { methods: ["sessions.active"], events: ["agent", "chat"] };
  private eventHandlers = new Map<string, Set<(payload: unknown) => void>>();
  private statusHandlers = new Set<(status: string) => void>();

  request = vi.fn(async (method: string): Promise<{ ok: boolean; payload?: unknown; error?: { message: string } }> => {
    if (method === "sessions.active") {
      return {
        ok: true,
        payload: {
          runs: [{
            sessionKey: "agent:writer:aa:launch",
            sessionId: "session-one",
            runId: "run-one",
            agentId: "writer",
            projectId: "project-one",
            startedAt: 100,
            origin: "chat",
          }],
        },
      };
    }
    if (method === "session_index.list") {
      return {
        ok: true,
        payload: {
          sessions: [{
            sessionKey: "agent:writer:aa:launch",
            sessionId: "session-one",
            agentId: "writer",
            projectId: "project-one",
            title: "Launch plan",
            createdAt: "2026-07-14T10:00:00.000Z",
            updatedAt: "2026-07-14T10:05:00.000Z",
          }],
        },
      };
    }
    if (method === "sessions.preview") {
      return {
        ok: true,
        payload: {
          previews: [{
            key: "agent:writer:aa:launch",
            items: this.previewItems,
          }],
        },
      };
    }
    if (method === "sessions.abort") {
      return { ok: true, payload: { status: "aborted", abortedRunId: "run-one" } };
    }
    return { ok: false, error: { message: `Unexpected method: ${method}` } };
  });

  on(event: string, handler: (payload: unknown) => void) {
    const handlers = this.eventHandlers.get(event) ?? new Set();
    handlers.add(handler);
    this.eventHandlers.set(event, handlers);
    return () => handlers.delete(handler);
  }

  onStatus(handler: (status: string) => void) {
    this.statusHandlers.add(handler);
    return () => { this.statusHandlers.delete(handler); };
  }

  emitStatus(next: string) {
    this.status = next;
    for (const handler of this.statusHandlers) handler(next);
  }

  emit(event: string, payload: unknown) {
    for (const handler of this.eventHandlers.get(event) ?? []) handler(payload);
  }
}

function wrapperFor(gateway: MockGatewayClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <GatewayContext.Provider value={gateway as never}>{children}</GatewayContext.Provider>;
  };
}

beforeEach(() => {
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => (
    window.setTimeout(() => callback(performance.now()), 0)
  ));
  vi.stubGlobal("cancelAnimationFrame", (frame: number) => window.clearTimeout(frame));
});

describe("useActiveAgentConversations", () => {
  it("enriches active runs, overlays live text and stops the exact run", async () => {
    const gateway = new MockGatewayClient();
    const { result, unmount } = renderHook(() => useActiveAgentConversations(), {
      wrapper: wrapperFor(gateway),
    });

    await waitFor(() => expect(result.current.conversations).toHaveLength(1));
    expect(result.current.conversations[0]).toMatchObject({
      sessionKey: "agent:writer:aa:launch",
      agentId: "writer",
      projectId: "project-one",
      latestLine: { role: "user", text: "Please prepare the launch plan" },
    });
    expect(gateway.request).toHaveBeenCalledWith("session_index.list", expect.objectContaining({
      sessionKeys: ["agent:writer:aa:launch"],
      includeTotal: false,
    }));

    act(() => {
      gateway.emit("agent", {
        sessionKey: "agent:writer:aa:launch",
        runId: "run-one",
        stream: "assistant",
        data: { text: "Writing the live answer" },
      });
    });
    await waitFor(() => {
      expect(result.current.conversations[0]?.liveText).toBe("Writing the live answer");
    });

    await act(async () => {
      await result.current.stopConversation(result.current.conversations[0]);
    });
    expect(gateway.request).toHaveBeenCalledWith("sessions.abort", {
      key: "agent:writer:aa:launch",
      runId: "run-one",
    });

    unmount();
  });

  it("reads the latest line as a preview: a job's event is the job's, plumbing gives way to the line before", async () => {
    const taskEvent =
      '[[oc:task-event]] {"type":"completed","taskId":"66f4cf89-fbed-4887-a816-a96686c174c8","jobId":"12babea1-4fd1-4cda-92ab-9949c93c40a8","taskTitle":"Write half-page recommendation memo"}\n\nTask "Write half-page recommendation memo" completed. Read job_status...';
    const summarised = new MockGatewayClient([
      { role: "assistant", text: "Dispatching the memo task now." },
      { role: "user", text: taskEvent },
    ]);
    const first = renderHook(() => useActiveAgentConversations(), { wrapper: wrapperFor(summarised) });
    await waitFor(() => expect(first.result.current.conversations).toHaveLength(1));
    expect(first.result.current.conversations[0]?.latestLine).toEqual({
      role: "user",
      text: "Task completed: Write half-page recommendation memo",
      source: "job",
    });
    first.unmount();

    const plumbing = new MockGatewayClient([
      { role: "user", text: "Please prepare the launch plan" },
      { role: "assistant", text: "<think>Plan first.</think>Here is the outline." },
      { role: "user", text: '[[oc:tools-loaded]] {"toolsets":["job-admin"],"tools":["job_create"]}' },
      { role: "assistant", text: "NO_REPLY" },
    ]);
    const second = renderHook(() => useActiveAgentConversations(), { wrapper: wrapperFor(plumbing) });
    await waitFor(() => expect(second.result.current.conversations).toHaveLength(1));
    expect(second.result.current.conversations[0]?.latestLine).toEqual({
      role: "assistant",
      text: "Here is the outline.",
      source: "author",
    });
    second.unmount();

    const nothing = new MockGatewayClient([
      { role: "user", text: '[[oc:hidden-kickoff]] Introduce yourself.' },
    ]);
    const third = renderHook(() => useActiveAgentConversations(), { wrapper: wrapperFor(nothing) });
    await waitFor(() => expect(third.result.current.conversations).toHaveLength(1));
    expect(third.result.current.conversations[0]?.latestLine).toBeNull();
    third.unmount();
  });

  it("commits active runs without waiting on slow enrichment and does not starve under sessions.changed churn", async () => {
    let resolveIndex: (() => void) | null = null;
    let resolvePreview: (() => void) | null = null;
    const gateway = new MockGatewayClient();
    gateway.request.mockImplementation(async (method: string) => {
      if (method === "sessions.active") {
        return {
          ok: true,
          payload: {
            runs: [{
              sessionKey: "agent:writer:acp:abc-1",
              sessionId: "s-1",
              runId: "r-1",
              agentId: "writer",
              projectId: "project-one",
              startedAt: Date.now() - 5_000,
              origin: "agent",
            }],
          },
        };
      }
      if (method === "session_index.list") {
        await new Promise<void>((resolve) => { resolveIndex = resolve; });
        return {
          ok: true,
          payload: {
            sessions: [{
              sessionKey: "agent:writer:acp:abc-1",
              sessionId: "s-1",
              agentId: "writer",
              projectId: "project-one",
              title: "Ops check desk",
              createdAt: new Date(Date.now() - 5_000).toISOString(),
              updatedAt: new Date().toISOString(),
            }],
          },
        };
      }
      if (method === "sessions.preview") {
        await new Promise<void>((resolve) => { resolvePreview = resolve; });
        return {
          ok: true,
          payload: {
            previews: [{ key: "agent:writer:acp:abc-1", items: [{ role: "assistant", text: "Running checks" }] }],
          },
        };
      }
      return { ok: true, payload: {} };
    });

    const { result, unmount } = renderHook(() => useActiveAgentConversations(), {
      wrapper: wrapperFor(gateway),
    });

    // Even while session_index.list and sessions.preview are still pending,
    // sessions.active has answered so conversations should already be populated.
    await waitFor(() => expect(result.current.conversations).toHaveLength(1));
    expect(result.current.loading).toBe(false);
    expect(result.current.conversations[0]?.previewLoaded).toBe(false);

    // Rapid sessions.changed churn and another sessions.active refresh during
    // slow enrichment must neither starve nor drop the in-flight titles/previews.
    act(() => {
      gateway.emit("sessions.changed", { sessionKey: "agent:writer:acp:abc-1" });
    });
    await act(async () => {
      await result.current.refresh();
    });
    await act(async () => {
      resolveIndex?.();
      resolvePreview?.();
    });
    await waitFor(() => expect(result.current.conversations[0]?.session?.title).toBe("Ops check desk"));
    expect(result.current.conversations[0]?.latestLine?.text).toBe("Running checks");
    expect(result.current.conversations[0]?.previewLoaded).toBe(true);
    unmount();
  });

  it("keeps previewLoaded false when sessions.preview fails or returns a per-session error", async () => {
    const failedRpc = new MockGatewayClient();
    failedRpc.request.mockImplementation(async (method: string) => {
      if (method === "sessions.active") {
        return {
          ok: true,
          payload: {
            runs: [{
              sessionKey: "agent:writer:aa:launch",
              sessionId: "s-1",
              runId: "r-1",
              agentId: "writer",
              projectId: "project-one",
              startedAt: 100,
              origin: "chat",
            }],
          },
        };
      }
      if (method === "session_index.list") return { ok: true, payload: { sessions: [] } };
      if (method === "sessions.preview") return { ok: false, error: { message: "Preview failed" } };
      return { ok: true, payload: {} };
    });
    const first = renderHook(() => useActiveAgentConversations(), { wrapper: wrapperFor(failedRpc) });
    await waitFor(() => expect(first.result.current.conversations).toHaveLength(1));
    await waitFor(() => expect(failedRpc.request).toHaveBeenCalledWith("sessions.preview", expect.anything()));
    expect(first.result.current.conversations[0]?.previewLoaded).toBe(false);
    first.unmount();

    const perSessionError = new MockGatewayClient();
    perSessionError.request.mockImplementation(async (method: string) => {
      if (method === "sessions.active") {
        return {
          ok: true,
          payload: {
            runs: [{
              sessionKey: "agent:writer:aa:launch",
              sessionId: "s-1",
              runId: "r-1",
              agentId: "writer",
              projectId: "project-one",
              startedAt: 100,
              origin: "chat",
            }],
          },
        };
      }
      if (method === "session_index.list") return { ok: true, payload: { sessions: [] } };
      if (method === "sessions.preview") {
        return { ok: true, payload: { previews: [{ key: "agent:writer:aa:launch", status: "error", items: [] }] } };
      }
      return { ok: true, payload: {} };
    });
    const second = renderHook(() => useActiveAgentConversations(), { wrapper: wrapperFor(perSessionError) });
    await waitFor(() => expect(second.result.current.conversations).toHaveLength(1));
    await waitFor(() => expect(perSessionError.request).toHaveBeenCalledWith("sessions.preview", expect.anything()));
    expect(second.result.current.conversations[0]?.previewLoaded).toBe(false);
    second.unmount();
  });

  it("keeps loading true while connecting and preserves the last good list on a refresh error", async () => {
    const gateway = new MockGatewayClient();
    gateway.status = "connecting";

    const { result, unmount } = renderHook(() => useActiveAgentConversations(), {
      wrapper: wrapperFor(gateway),
    });

    // Never report settled empty while still waiting on the first connection.
    expect(result.current.loading).toBe(true);

    act(() => {
      gateway.emitStatus("connected");
    });
    await waitFor(() => expect(result.current.conversations).toHaveLength(1));
    expect(result.current.loading).toBe(false);

    // A later transient failure keeps the last good conversations visible.
    gateway.request.mockResolvedValueOnce({ ok: false, error: { message: "Temporary timeout" } });
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.conversations).toHaveLength(1);
    expect(result.current.error).toBe("Temporary timeout");
    unmount();
  });
});
