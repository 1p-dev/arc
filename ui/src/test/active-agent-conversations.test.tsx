/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GatewayContext } from "@/gateway/store";
import { useActiveAgentConversations } from "@/hooks/useActiveAgentConversations";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

class MockGatewayClient {
  status = "connected";
  error = null;
  snapshot = null;
  serverInfo = null;
  features = { methods: ["sessions.active"], events: ["agent", "chat"] };
  private eventHandlers = new Map<string, Set<(payload: unknown) => void>>();

  request = vi.fn(async (method: string) => {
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
            items: [{ role: "user", text: "Please prepare the launch plan" }],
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

  onStatus() {
    return () => undefined;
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
});
