import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { useExecApprovals } from "@/gateway/execApprovals";
import { GatewayContext } from "@/gateway/store";

describe("useExecApprovals", () => {
  it("hydrates pending approvals, consumes live events and resolves through the gateway", async () => {
    const eventHandlers = new Map<string, (payload: unknown) => void>();
    const request = vi.fn(async (method: string) =>
      method === "exec.approval.list"
        ? {
            ok: true,
            payload: {
              approvals: [
                {
                  id: "approval-1",
                  createdAtMs: Date.now(),
                  expiresAtMs: Date.now() + 60_000,
                  request: { command: "echo one", agentId: "main" },
                },
              ],
            },
          }
        : { ok: true },
    );
    const gateway = {
      status: "connected",
      request,
      on: (event: string, handler: (payload: unknown) => void) => {
        eventHandlers.set(event, handler);
        return () => eventHandlers.delete(event);
      },
      onStatus: () => () => {},
    };
    const wrapper = ({ children }: { children: ReactNode }) => (
      <GatewayContext.Provider value={gateway as never}>{children}</GatewayContext.Provider>
    );

    const { result } = renderHook(() => useExecApprovals(), { wrapper });
    await waitFor(() => expect(result.current.approvals).toHaveLength(1));

    act(() => {
      eventHandlers.get("exec.approval.requested")?.({
        id: "approval-2",
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 60_000,
        request: { command: "echo two", agentId: "worker" },
      });
    });
    expect(result.current.approvals.map((entry) => entry.id)).toEqual(["approval-1", "approval-2"]);

    await act(async () => {
      await result.current.resolve("approval-2", "deny");
    });
    expect(request).toHaveBeenCalledWith("exec.approval.resolve", {
      id: "approval-2",
      decision: "deny",
    });
    expect(result.current.approvals.map((entry) => entry.id)).toEqual(["approval-1"]);
  });
});
