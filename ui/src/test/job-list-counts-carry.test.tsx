/** @vitest-environment jsdom */

// The job list's per-tab counts must survive a view switch. The server
// computes them over the full derived set -- search + project scoped, view
// ignored -- so a tab click does not invalidate them. Dropping them to zero
// for the round-trip re-ran the strip's hide-empty-tabs rule on every click,
// which removed and re-added whole tabs: the jumping Jobs menu.

import { renderHook, act, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Deferred = { resolve: (payload: unknown) => void };
const pending: Deferred[] = [];

// One stable gateway object. Returning a fresh one per render re-memoises
// useJobsApi, which re-creates refresh, which re-runs its effect: an infinite
// loop that OOMs the worker rather than failing.
const GATEWAY = {
  request: (_method: string, _params?: unknown) =>
    new Promise((resolve) => {
      pending.push({
        resolve: (payload: unknown) => resolve({ ok: true, payload }),
      });
    }),
};

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => GATEWAY,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: () => {},
}));

import { useJobList, type ListJobsParams } from "@/gateway/jobsApi";

const COUNTS = {
  all: 41, active: 0, working: 0, needs_input: 0, paused: 0,
  completed: 34, failed: 1, cancelled: 6, archived: 0,
};

function page(view: string, total: number) {
  return { jobs: [], total, offset: 0, limit: 20, counts: COUNTS, view };
}

describe("useJobList counts carry", () => {
  beforeEach(() => {
    pending.length = 0;
  });

  it("keeps the counts while a view switch is in flight, and drops them on a scope change", async () => {
    const { result, rerender } = renderHook(
      (params: ListJobsParams) => useJobList(params),
      { initialProps: { view: "all" } as ListJobsParams },
    );

    expect(result.current.counts).toBeUndefined();
    await waitFor(() => expect(pending.length).toBe(1));
    await act(async () => pending[0]!.resolve(page("all", 41)));
    expect(result.current.counts).toEqual(COUNTS);

    // Tab click: same search and project, different view. The old counts must
    // hold while the request is out -- zeros here is the jumping-menu bug.
    rerender({ view: "completed" } as ListJobsParams);
    expect(result.current.loading).toBe(true);
    expect(result.current.jobs).toEqual([]);
    expect(result.current.counts).toEqual(COUNTS);

    await waitFor(() => expect(pending.length).toBe(2));
    await act(async () => pending[1]!.resolve(page("completed", 34)));
    expect(result.current.total).toBe(34);
    expect(result.current.counts).toEqual(COUNTS);

    // Project change: a genuinely different set, so carried counts would be
    // wrong. They clear until the scoped response lands.
    rerender({ view: "completed", projectId: "p2" } as ListJobsParams);
    expect(result.current.counts).toBeUndefined();
  });
});
