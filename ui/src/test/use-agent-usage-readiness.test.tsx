/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { useAgentUsage } from "@/hooks/useAgentUsage";

describe("useAgentUsage readiness", () => {
  it("does not expose the cached order as authoritative before gateway hydration settles", async () => {
    let gatewayStatus = "connecting";
    let statusListener!: (status: string) => void;
    let resolveRequest!: (value: {
      ok: boolean;
      payload: { usage: { main: { count: number; lastUsedAt: number } } };
    }) => void;
    const request = vi.fn(() => new Promise((resolve) => {
      resolveRequest = resolve;
    }));
    const gateway = {
      get status() { return gatewayStatus; },
      request,
      onStatus: vi.fn((listener: (status: string) => void) => {
        statusListener = listener;
        return () => {};
      }),
    };
    const wrapper = ({ children }: { children: ReactNode }) => (
      <GatewayContext.Provider value={gateway as never}>{children}</GatewayContext.Provider>
    );

    const { result } = renderHook(() => useAgentUsage(), { wrapper });

    expect(request).not.toHaveBeenCalled();
    expect(result.current.ready).toBe(false);

    act(() => {
      gatewayStatus = "connected";
      statusListener("connected");
    });

    expect(request).toHaveBeenCalledWith("agent-usage.get", {});
    expect(result.current.ready).toBe(false);

    act(() => {
      resolveRequest({
        ok: true,
        payload: { usage: { main: { count: 2, lastUsedAt: 123 } } },
      });
    });

    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.usage.main).toEqual({ count: 2, lastUsedAt: 123 });
  });
});
