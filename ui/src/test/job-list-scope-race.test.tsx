/** @vitest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { request },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: vi.fn(),
}));

import { useJobList } from "@/gateway/jobsApi";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function page(id: string, total: number, active: number) {
  return {
    ok: true as const,
    payload: {
      jobs: [{ id }],
      total,
      counts: { active, all: total },
    },
  };
}

beforeEach(() => {
  state.request.mockReset();
});

describe("useJobList scope snapshots", () => {
  it("clears all-project results during render and ignores their superseded response", async () => {
    const initialAll = deferred<ReturnType<typeof page>>();
    const staleAllRefresh = deferred<ReturnType<typeof page>>();
    const selectedProject = deferred<ReturnType<typeof page>>();
    state.request
      .mockImplementationOnce(() => initialAll.promise)
      .mockImplementationOnce(() => staleAllRefresh.promise)
      .mockImplementationOnce(() => selectedProject.promise);

    const { result, rerender } = renderHook(
      ({ projectId }: { projectId?: string }) => useJobList({ view: "active", projectId }),
      { initialProps: { projectId: undefined } },
    );

    initialAll.resolve(page("all-project-job", 7, 4));
    await waitFor(() => expect(result.current.jobs.map((job) => job.id)).toEqual(["all-project-job"]));
    expect(result.current.total).toBe(7);
    expect(result.current.counts?.active).toBe(4);

    act(() => {
      void result.current.refresh();
    });
    await waitFor(() => expect(state.request).toHaveBeenCalledTimes(2));

    rerender({ projectId: "project-a" });

    expect(result.current.jobs).toEqual([]);
    expect(result.current.total).toBe(0);
    expect(result.current.counts).toBeUndefined();
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(state.request).toHaveBeenCalledTimes(3));
    expect(state.request.mock.calls[2]?.[1]).toEqual(expect.objectContaining({ projectId: "project-a" }));

    selectedProject.resolve(page("selected-project-job", 1, 1));
    await waitFor(() => {
      expect(result.current.jobs.map((job) => job.id)).toEqual(["selected-project-job"]);
      expect(result.current.loading).toBe(false);
    });

    staleAllRefresh.resolve(page("stale-all-project-job", 12, 9));
    await act(async () => {
      await staleAllRefresh.promise;
    });

    expect(result.current.jobs.map((job) => job.id)).toEqual(["selected-project-job"]);
    expect(result.current.total).toBe(1);
    expect(result.current.counts?.active).toBe(1);
  });
});
