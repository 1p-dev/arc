/** @vitest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import { GatewayContext } from "@/gateway/store";
import { getAgentTools, useAgentTools } from "@/monitors/hooks";

describe("agent tool configuration client", () => {
  it("turns an unknown-agent response into useful user-facing copy", async () => {
    const gateway = {
      request: vi.fn(async () => ({
        ok: false,
        payload: { error: "unknown_agent", agentId: "deleted-agent" },
      })),
    };

    await expect(getAgentTools(gateway as never, "deleted-agent")).rejects.toThrow(
      'Agent "deleted-agent" was not found. It may have been deleted.',
    );
  });

  it("loads after a gateway connection that arrives after mount", async () => {
    let status = "disconnected";
    let onStatus: ((next: string) => void) | undefined;
    const request = vi.fn(async () => ({
      ok: true,
      payload: {
        agentId: "scout",
        stored: false,
        policySource: "role-default",
        group: "worker",
        alsoAllow: [],
        deny: [],
        resolved: { profile: "coding" },
        current: { profile: "coding" },
      },
    }));
    const gateway = {
      get status() {
        return status;
      },
      request,
      onStatus: vi.fn((handler: (next: string) => void) => {
        onStatus = handler;
        return vi.fn();
      }),
    };
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(GatewayContext.Provider, { value: gateway as never }, children);

    const { result } = renderHook(() => useAgentTools("scout"), { wrapper });
    expect(request).not.toHaveBeenCalled();

    await act(async () => {
      status = "connected";
      onStatus?.("connected");
    });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(request).toHaveBeenCalledWith("agent.tools.get", { agentId: "scout" });
    expect(result.current.state?.agentId).toBe("scout");
  });
});
