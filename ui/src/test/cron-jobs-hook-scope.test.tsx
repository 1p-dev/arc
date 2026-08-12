/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  request: vi.fn(),
  onStatus: vi.fn(() => () => undefined),
}));

import { GatewayContext } from "@/gateway/store";
import { useCronJobs } from "@/hooks/useCronJobs";

const gateway = {
  status: "connected",
  request: state.request,
  onStatus: state.onStatus,
};

function Wrapper({ children }: { children: ReactNode }) {
  return <GatewayContext.Provider value={gateway as never}>{children}</GatewayContext.Provider>;
}

beforeEach(() => {
  state.request.mockReset().mockImplementation(async (method: string) => {
    if (method === "cron.list") {
      return {
        ok: true,
        payload: {
          jobs: [],
          total: 0,
          offset: 0,
          limit: 50,
          hasMore: false,
          summary: { total: 0, enabledCount: 0, runningCount: 0, nextRunAtMs: null },
        },
      };
    }
    if (method === "cron.status") return { ok: true, payload: { running: false } };
    if (method === "cron.runs") {
      return { ok: true, payload: { entries: [], total: 0, offset: 0, limit: 20, hasMore: false } };
    }
    throw new Error(`Unexpected method: ${method}`);
  });
  state.onStatus.mockClear();
});

describe("useCronJobs project scope", () => {
  it("scopes jobs and run history, then omits projectId for all projects", async () => {
    const { result, rerender } = renderHook(
      ({ projectId }: { projectId?: string }) => useCronJobs(projectId),
      { initialProps: { projectId: "project-a" }, wrapper: Wrapper },
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(state.request).toHaveBeenCalledWith(
      "cron.list",
      expect.objectContaining({ projectId: "project-a" }),
    );
    expect(result.current.summary).toEqual({
      total: 0,
      enabledCount: 0,
      runningCount: 0,
      nextRunAtMs: null,
    });

    await act(async () => {
      await result.current.loadJobs({ query: "alpha", sortBy: "name" });
      await result.current.loadJobs({ offset: 50, append: true });
    });
    const pagedListCall = [...state.request.mock.calls]
      .reverse()
      .find(([method]) => method === "cron.list");
    expect(pagedListCall?.[1]).toEqual(expect.objectContaining({
      projectId: "project-a",
      query: "alpha",
      sortBy: "name",
      offset: 50,
    }));

    await act(async () => {
      await result.current.loadRuns({ scope: "all" });
    });
    expect(state.request).toHaveBeenCalledWith(
      "cron.runs",
      expect.objectContaining({ projectId: "project-a", scope: "all" }),
    );

    state.request.mockClear();
    rerender({ projectId: undefined });
    await waitFor(() => expect(result.current.loading).toBe(false));
    const listCall = state.request.mock.calls.find(([method]) => method === "cron.list");
    expect(listCall?.[1]).not.toHaveProperty("projectId");

    await act(async () => {
      await result.current.loadRuns({ scope: "all" });
    });
    const runsCall = [...state.request.mock.calls].reverse().find(([method]) => method === "cron.runs");
    expect(runsCall?.[1]).not.toHaveProperty("projectId");
  });
});
