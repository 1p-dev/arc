/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: vi.fn(),
}));

import { GatewayContext } from "@/gateway/store";
import { useOperatorInbox } from "@/gateway/jobsApi";
import { useRecentSessions } from "@/monitors/hooks";

const request = vi.fn();
const gateway = {
  status: "connected",
  request,
  onStatus: vi.fn(() => () => undefined),
};

function Wrapper({ children }: { children: ReactNode }) {
  return <GatewayContext.Provider value={gateway as never}>{children}</GatewayContext.Provider>;
}

beforeEach(() => {
  request.mockReset();
  gateway.onStatus.mockClear();
});

describe("Projects activity and dashboard scope", () => {
  it("gates the Activity inbox while unresolved and omits projectId in All projects", async () => {
    request.mockResolvedValue({
      ok: true,
      payload: { messages: [], total: 0, offset: 0, limit: 20 },
    });
    const { result, rerender } = renderHook(
      ({ enabled, projectId }: { enabled: boolean; projectId?: string }) =>
        useOperatorInbox({ enabled, projectId, limit: 20, poll: false }),
      { wrapper: Wrapper, initialProps: { enabled: false, projectId: undefined } },
    );

    expect(result.current.messages).toEqual([]);
    expect(result.current.loading).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(request).not.toHaveBeenCalled();

    rerender({ enabled: true, projectId: undefined });
    await waitFor(() => expect(request).toHaveBeenCalledWith("job.operatorInbox", expect.anything()));
    const params = request.mock.calls.at(-1)?.[1];
    expect(params).not.toHaveProperty("projectId");
  });

  it("passes projectId to the Activity inbox and hides the previous project's page while switching", async () => {
    let resolveSecond!: (value: unknown) => void;
    request.mockImplementation((method: string, params: { projectId?: string }) => {
      expect(method).toBe("job.operatorInbox");
      if (params.projectId === "project-a") {
        return Promise.resolve({
          ok: true,
          payload: {
            messages: [{ id: "message-a", toAgentId: "operator", readBy: [] }],
            total: 1,
            offset: 0,
            limit: 20,
          },
        });
      }
      return new Promise((resolve) => { resolveSecond = resolve; });
    });

    const { result, rerender } = renderHook(
      ({ projectId }) => useOperatorInbox({ projectId, limit: 20, poll: false }),
      { wrapper: Wrapper, initialProps: { projectId: "project-a" } },
    );
    await waitFor(() => expect(result.current.messages.map((message) => message.id)).toEqual(["message-a"]));

    rerender({ projectId: "project-b" });
    expect(result.current.messages).toEqual([]);
    expect(result.current.loading).toBe(true);
    expect(request).toHaveBeenCalledWith(
      "job.operatorInbox",
      expect.objectContaining({ projectId: "project-b" }),
    );

    await act(async () => {
      resolveSecond({ ok: true, payload: { messages: [], total: 0, offset: 0, limit: 20 } });
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
  });

  it("ignores a late inbox response from the previous project", async () => {
    let resolveA!: (value: unknown) => void;
    request.mockImplementation((_method: string, params: { projectId?: string }) => {
      if (params.projectId === "project-a") {
        return new Promise((resolve) => { resolveA = resolve; });
      }
      return Promise.resolve({
        ok: true,
        payload: {
          messages: [{ id: "message-b", toAgentId: "operator", readBy: [] }],
          total: 1,
          offset: 0,
          limit: 20,
        },
      });
    });

    const { result, rerender } = renderHook(
      ({ projectId }) => useOperatorInbox({ projectId, limit: 20, poll: false }),
      { wrapper: Wrapper, initialProps: { projectId: "project-a" } },
    );
    await waitFor(() => expect(request).toHaveBeenCalledWith(
      "job.operatorInbox",
      expect.objectContaining({ projectId: "project-a" }),
    ));

    rerender({ projectId: "project-b" });
    await waitFor(() => expect(result.current.messages.map((message) => message.id)).toEqual(["message-b"]));

    await act(async () => {
      resolveA({
        ok: true,
        payload: {
          messages: [{ id: "message-a", toAgentId: "operator", readBy: [] }],
          total: 1,
          offset: 0,
          limit: 20,
        },
      });
    });
    expect(result.current.messages.map((message) => message.id)).toEqual(["message-b"]);
    expect(result.current.loading).toBe(false);
  });

  it("passes projectId to dashboard recent sessions and never paints the old project's chats", async () => {
    let resolveSecond!: (value: unknown) => void;
    request.mockImplementation((method: string, params: { projectId?: string }) => {
      expect(method).toBe("session_index.list");
      if (params.projectId === "project-a") {
        return Promise.resolve({
          ok: true,
          payload: {
            sessions: [{
              sessionKey: "agent:main:aa:a",
              sessionId: "a",
              agentId: "main",
              updatedAt: "2026-07-12T00:00:00.000Z",
            }],
          },
        });
      }
      return new Promise((resolve) => { resolveSecond = resolve; });
    });

    const { result, rerender } = renderHook(
      ({ projectId }) => useRecentSessions([{ id: "main" }], "", true, projectId),
      { wrapper: Wrapper, initialProps: { projectId: "project-a" } },
    );
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));

    rerender({ projectId: "project-b" });
    expect(result.current.sessions).toEqual([]);
    expect(result.current.loading).toBe(true);
    expect(request).toHaveBeenCalledWith(
      "session_index.list",
      expect.objectContaining({ projectId: "project-b" }),
    );

    await act(async () => {
      resolveSecond({ ok: true, payload: { sessions: [] } });
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
  });

  it("makes dashboard recent chats global in All projects", async () => {
    request.mockResolvedValue({ ok: true, payload: { sessions: [] } });

    renderHook(() => useRecentSessions([{ id: "main" }], "", true, undefined), {
      wrapper: Wrapper,
    });

    await waitFor(() => expect(request).toHaveBeenCalledWith("session_index.list", expect.anything()));
    const params = request.mock.calls.at(-1)?.[1];
    expect(params).not.toHaveProperty("projectId");
  });
});
