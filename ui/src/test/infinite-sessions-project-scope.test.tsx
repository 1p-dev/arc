/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Search page's own tests mock this hook, so they would keep passing if the
 * Project it hands over never reached the wire. This is the other half: the
 * hook, against a stub gateway, one layer below the page (#436).
 */

import { GatewayContext } from "@/gateway/store";
import { useInfiniteSessions } from "@/monitors/hooks";

const request = vi.fn();

const gateway = {
  status: "connected",
  request,
  onStatus: vi.fn(() => () => undefined),
};

function wrapper({ children }: { children: ReactNode }) {
  return <GatewayContext.Provider value={gateway as never}>{children}</GatewayContext.Provider>;
}

function lastParams(): Record<string, unknown> {
  return (request.mock.calls.at(-1)?.[1] ?? {}) as Record<string, unknown>;
}

beforeEach(() => {
  request.mockReset().mockResolvedValue({ ok: true, payload: { sessions: [], total: 0 } });
});

describe("useInfiniteSessions project scope", () => {
  it("sends the Project to session_index.list", async () => {
    renderHook(() => useInfiniteSessions({ projectId: "project-a" }), { wrapper });

    await waitFor(() => expect(request).toHaveBeenCalledWith("session_index.list", expect.anything()));
    expect(lastParams().projectId).toBe("project-a");
  });

  it("omits it entirely for an installation-wide list", async () => {
    renderHook(() => useInfiniteSessions({}), { wrapper });

    await waitFor(() => expect(request).toHaveBeenCalled());
    expect(lastParams()).not.toHaveProperty("projectId");
  });

  it("carries the Project alongside an agent filter", async () => {
    renderHook(() => useInfiniteSessions({ agentId: "support", projectId: "project-a" }), { wrapper });

    await waitFor(() => expect(request).toHaveBeenCalled());
    expect(lastParams().agentId).toBe("support");
    expect(lastParams().projectId).toBe("project-a");
  });

  it("refetches when the operator switches Project", async () => {
    const { rerender } = renderHook(
      ({ projectId }: { projectId: string }) => useInfiniteSessions({ projectId }),
      { wrapper, initialProps: { projectId: "project-a" } },
    );

    await waitFor(() => expect(request).toHaveBeenCalled());
    request.mockClear();

    rerender({ projectId: "project-b" });

    await waitFor(() => expect(request).toHaveBeenCalled());
    expect(lastParams().projectId).toBe("project-b");
  });

  it("drops the previous Project's rows while the new ones load", async () => {
    request.mockResolvedValue({
      ok: true,
      payload: { sessions: [{ sessionKey: "agent:support:main", agentId: "support" }], total: 1 },
    });

    const { result, rerender } = renderHook(
      ({ projectId }: { projectId: string }) => useInfiniteSessions({ projectId }),
      { wrapper, initialProps: { projectId: "project-a" } },
    );

    await waitFor(() => expect(result.current.sessions).toHaveLength(1));

    // Never resolves: the point is what is on screen mid-switch.
    request.mockReturnValue(new Promise(() => {}));
    rerender({ projectId: "project-b" });

    expect(result.current.sessions).toEqual([]);
    expect(result.current.loading).toBe(true);
  });
});
