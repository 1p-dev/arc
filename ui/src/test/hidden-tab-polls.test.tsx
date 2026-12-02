/** @vitest-environment jsdom */

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import { getOrchestrationEventStream, type OrchestrationEvent } from "@/gateway/orchestrationEvents";

const state = vi.hoisted(() => {
  const request = vi.fn(async (method: string, _params?: unknown) => {
    if (method === "operator.listRequests") {
      return { ok: true, payload: { requests: [] } };
    }
    if (method === "job.operatorInbox") {
      return { ok: true, payload: { messages: [], total: 0, offset: 0, limit: 50 } };
    }
    if (method === "job.get") {
      return { ok: true, payload: { job: { id: "job-1" }, tasks: [], messages: [], runs: [] } };
    }
    if (method === "job.activities") {
      return { ok: true, payload: { activities: [] } };
    }
    return { ok: true, payload: {} };
  });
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
  useOrchestrationEvents: () => {},
}));

import {
  useJobActivities,
  useJobDetail,
  useJobHealthCheck,
  useOperatorInbox,
  useOperatorRequests,
} from "@/gateway/jobsApi";

function callsFor(method: string): number {
  return state.request.mock.calls.filter(([called]) => called === method).length;
}

function setVisibility(value: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => value,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

function createStreamGateway(
  onRequest: (method: string, params?: unknown) => unknown | Promise<unknown>,
): GatewayClient {
  return {
    status: "connected",
    request: vi.fn(async (method: string, params?: unknown) => ({
      ok: true,
      payload: await onRequest(method, params),
    })),
    onStatus: vi.fn(() => () => {}),
  } as unknown as GatewayClient;
}

beforeEach(() => {
  state.request.mockClear();
  setVisibility("visible");
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  setVisibility("visible");
});

describe("hidden-tab visibility guard on UI polls (T-1201)", () => {
  it("pauses operator.listRequests while hidden and catches up on return", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderHook(() =>
      useOperatorRequests({
        status: "pending",
        limit: 50,
        includeUnreadNotices: true,
      }),
    );

    await waitFor(() => expect(callsFor("operator.listRequests")).toBe(2));

    act(() => setVisibility("hidden"));
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(callsFor("operator.listRequests")).toBe(2);

    act(() => setVisibility("visible"));
    await waitFor(() => expect(callsFor("operator.listRequests")).toBe(4));

    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    await waitFor(() => expect(callsFor("operator.listRequests")).toBe(6));
  });

  it("pauses job.healthCheck while hidden and catches up on return", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderHook(() => useJobHealthCheck());

    await waitFor(() => expect(callsFor("job.healthCheck")).toBe(1));

    act(() => setVisibility("hidden"));
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(callsFor("job.healthCheck")).toBe(1);

    act(() => setVisibility("visible"));
    await waitFor(() => expect(callsFor("job.healthCheck")).toBe(2));

    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    await waitFor(() => expect(callsFor("job.healthCheck")).toBe(3));
  });

  it("does not fire job.healthCheck when mounted in a hidden tab until shown", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setVisibility("hidden");

    renderHook(() => useJobHealthCheck());
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(callsFor("job.healthCheck")).toBe(0);

    act(() => setVisibility("visible"));
    await waitFor(() => expect(callsFor("job.healthCheck")).toBe(1));
  });

  it("pauses orchestration.events.since while hidden and resumes from the saved cursor on return", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls: Array<{ method: string; params?: unknown }> = [];
    const missedEvent: OrchestrationEvent = {
      seq: 46,
      type: "job.updated",
      scopeKey: "job:1",
      entityType: "job",
      entityId: "job-1",
      createdAt: "2026-12-01T13:30:00.000Z",
    };

    let sinceCount = 0;
    const gateway = createStreamGateway((method, params) => {
      calls.push({ method, params });
      if (method === "orchestration.events.cursor") {
        return { cursor: 42 };
      }
      if (method === "orchestration.events.since") {
        sinceCount += 1;
        if (sinceCount === 1) {
          return { events: [], nextCursor: 45 };
        }
        if (sinceCount === 2) {
          return { events: [missedEvent], nextCursor: 46 };
        }
        return { events: [], nextCursor: 46 };
      }
      return {};
    });

    const received: OrchestrationEvent[] = [];
    const stream = getOrchestrationEventStream(gateway);
    const unsubscribe = stream.subscribe((event) => {
      received.push(event);
    });

    try {
      await waitFor(() =>
        expect(calls.filter((c) => c.method === "orchestration.events.since")).toHaveLength(1),
      );

      setVisibility("hidden");
      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      expect(calls.filter((c) => c.method === "orchestration.events.since")).toHaveLength(1);
      expect(calls.filter((c) => c.method === "orchestration.events.cursor")).toHaveLength(1);

      setVisibility("visible");
      await waitFor(() =>
        expect(calls.filter((c) => c.method === "orchestration.events.since")).toHaveLength(2),
      );
      expect(
        (calls.filter((c) => c.method === "orchestration.events.since")[1]?.params as { cursor?: number })
          ?.cursor,
      ).toBe(45);
      expect(received).toEqual([missedEvent]);

      await act(async () => {
        vi.advanceTimersByTime(2_500);
      });
      await waitFor(() =>
        expect(calls.filter((c) => c.method === "orchestration.events.since")).toHaveLength(3),
      );
    } finally {
      unsubscribe();
    }
  });

  it("does not schedule follow-up orchestration.events.since polls if hidden mid-request", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls: string[] = [];
    let releaseFirstSince: ((value: unknown) => void) | null = null;
    let sinceCalls = 0;

    const gateway = createStreamGateway((method) => {
      calls.push(method);
      if (method === "orchestration.events.cursor") {
        return { cursor: 10 };
      }
      if (method === "orchestration.events.since") {
        sinceCalls += 1;
        if (sinceCalls === 1) {
          return new Promise((resolve) => {
            releaseFirstSince = resolve;
          });
        }
        return { events: [], nextCursor: 11 };
      }
      return {};
    });

    const stream = getOrchestrationEventStream(gateway);
    const unsubscribe = stream.subscribe(() => {});

    try {
      await waitFor(() => expect(releaseFirstSince).not.toBeNull());

      // Tab hides while the first poll is still in flight.
      setVisibility("hidden");
      releaseFirstSince!({ events: [], nextCursor: 11 });

      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      expect(calls.filter((m) => m === "orchestration.events.since")).toHaveLength(1);

      // Showing the tab catches up immediately.
      setVisibility("visible");
      await waitFor(() =>
        expect(calls.filter((m) => m === "orchestration.events.since")).toHaveLength(2),
      );
    } finally {
      unsubscribe();
    }
  });

  it("pauses useOperatorInbox, useJobDetail, and useJobActivities while hidden", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderHook(() => {
      useOperatorInbox();
      useJobDetail("job-1");
      useJobActivities("job-1");
    });

    await waitFor(() => {
      expect(callsFor("job.operatorInbox")).toBe(1);
      expect(callsFor("job.get")).toBe(1);
      expect(callsFor("job.activities")).toBe(1);
    });

    act(() => setVisibility("hidden"));
    await act(async () => {
      vi.advanceTimersByTime(6 * 60_000);
    });
    expect(callsFor("job.operatorInbox")).toBe(1);
    expect(callsFor("job.get")).toBe(1);
    expect(callsFor("job.activities")).toBe(1);

    act(() => setVisibility("visible"));
    await waitFor(() => {
      expect(callsFor("job.operatorInbox")).toBe(2);
      expect(callsFor("job.get")).toBe(2);
      expect(callsFor("job.activities")).toBe(2);
    });
  });
});
