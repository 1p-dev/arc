/** @vitest-environment jsdom */

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const request = vi.fn(async (_method: string, _params?: unknown) => ({ ok: true, payload: { jobs: [], total: 0 } }));
  return {
    request,
    gateway: { request },
    handler: undefined as undefined | ((event: { type: string }) => void),
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: (handler: (event: { type: string }) => void) => {
    state.handler = handler;
  },
}));

import { useJobList } from "@/gateway/jobsApi";

const listCalls = () => state.request.mock.calls.filter(([method]) => method === "job.list").length;

function setVisibility(value: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  state.request.mockClear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  setVisibility("visible");
});

describe("the job list's reads", () => {
  it("reads once for a burst of job, task and run events, not once per event", async () => {
    renderHook(() => useJobList({ limit: 1000 }));
    await waitFor(() => expect(listCalls()).toBe(1));

    act(() => {
      for (let i = 0; i < 60; i += 1) {
        state.handler?.({ type: ["job.updated", "tasks.updated", "runs.updated"][i % 3] });
      }
    });
    await waitFor(() => expect(listCalls()).toBe(2));
    await act(() => new Promise((resolve) => setTimeout(resolve, 1_200)));
    expect(listCalls()).toBe(2);
  });

  it("does not poll while the tab is hidden, and reads once when it comes back", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderHook(() => useJobList({ limit: 1000 }));
    await waitFor(() => expect(listCalls()).toBe(1));

    act(() => setVisibility("hidden"));
    await act(async () => {
      vi.advanceTimersByTime(5 * 60_000);
    });
    expect(listCalls()).toBe(1);

    act(() => setVisibility("visible"));
    await waitFor(() => expect(listCalls()).toBe(2));
  });
});
