/** @vitest-environment jsdom */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  EngramCoordinatorSnapshot,
  EngramRun,
} from "@/gateway/engramCoordinatorApi";

const mocks = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    listeners,
    listEngramRuns: vi.fn(),
    gateway: {
      on: vi.fn((_event: string, listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }),
    },
  };
});

vi.mock("@/gateway/hooks", () => ({ useGateway: () => mocks.gateway }));
vi.mock("@/gateway/engramCoordinatorApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/engramCoordinatorApi")>()),
  listEngramRuns: mocks.listEngramRuns,
}));

import { EngramHistory } from "@/components/engram/EngramHistory";

const snapshot: EngramCoordinatorSnapshot = {
  settings: {
    enabled: true,
    operatorPaused: false,
    maxConcurrent: 2,
    scanIntervalSeconds: 60,
    minStartIntervalMinutes: 60,
    healthCheckIntervalMinutes: 10,
    healthReplyMinutes: 5,
    pauseOnResourcePressure: true,
    pauseOnLowCapacity: true,
    capacityReservePercent: 10,
    cooldownUntil: null,
    consecutiveFailures: 0,
    lastFailureAt: null,
    lastFailureReason: null,
    circuitDisabledAt: null,
    circuitDisabledReason: null,
    probationAfterAt: null,
    updatedAt: "2026-07-21T12:00:00.000Z",
  },
  circuit: {
    cooldownUntil: null,
    consecutiveFailures: 0,
    lastFailureAt: null,
    lastFailureReason: null,
    circuitDisabledAt: null,
    circuitDisabledReason: null,
    probationAfterAt: null,
  },
  pause: { paused: false, code: null, reason: null },
  activeCount: 0,
  queuedCount: 0,
  lastScanAt: null,
  nextScanAt: null,
  memorySpaces: {
    items: [],
    total: 0,
    hasMore: false,
    limit: 200,
    offset: 0,
  },
};

function run(id: string, slug: string, status: EngramRun["status"] = "completed"): EngramRun {
  return {
    id,
    queueId: null,
    slug,
    triggerKind: "automatic",
    reason: "files",
    status,
    queuedAt: 1_753_097_000_000,
    startedAt: 1_753_097_100_000,
    finishedAt: 1_753_097_160_000,
    sessionKey: `agent:engram:${id}`,
    agentRunId: id,
    pendingBefore: 3,
    pendingAfter: 0,
    summary: null,
    error: null,
  };
}

function page(items: EngramRun[], total: number, offset: number) {
  return {
    items,
    total,
    hasMore: offset + items.length < total,
    limit: 40,
    offset,
  };
}

function emitCoordinatorUpdate() {
  act(() => {
    for (const listener of mocks.listeners) listener();
  });
}

beforeEach(() => {
  mocks.listeners.clear();
  mocks.listEngramRuns.mockReset();
  mocks.gateway.on.mockClear();
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    bottom: 10_001,
    height: 1,
    left: 0,
    right: 1,
    top: 10_000,
    width: 1,
    x: 0,
    y: 10_000,
    toJSON: () => ({}),
  } as DOMRect);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Engram run history", () => {
  it("keeps loaded pages when a coordinator event refreshes the first page", async () => {
    mocks.listEngramRuns
      .mockResolvedValueOnce(page([
        run("run-2", "second-memory"),
        run("run-1", "first-memory"),
      ], 3, 0))
      .mockResolvedValueOnce(page([
        run("run-0", "older-loaded-memory", "timed_out"),
      ], 3, 2))
      .mockResolvedValueOnce(page([
        run("run-3", "new-memory"),
        run("run-2", "second-memory"),
      ], 4, 0));

    render(<MemoryRouter><EngramHistory snapshot={snapshot} /></MemoryRouter>);

    expect(await screen.findByRole("link", { name: "first-memory" })).toHaveAttribute(
      "href",
      "/manage/memories/first-memory",
    );
    fireEvent.click(screen.getByRole("button", { name: /Load more/ }));
    expect(await screen.findByText("older-loaded-memory")).toBeInTheDocument();
    expect(screen.getByText("health reply missed")).toBeInTheDocument();

    emitCoordinatorUpdate();

    expect(await screen.findByText("new-memory", {}, { timeout: 1_500 })).toBeInTheDocument();
    expect(screen.getByText("older-loaded-memory")).toBeInTheDocument();
    expect(mocks.listEngramRuns).toHaveBeenLastCalledWith(
      mocks.gateway,
      { limit: 40, offset: 0 },
    );
  });

  it("shows a refresh error without removing existing history", async () => {
    mocks.listEngramRuns
      .mockResolvedValueOnce(page([run("run-1", "retained-memory")], 1, 0))
      .mockRejectedValueOnce(new Error("coordinator unavailable"));

    render(<MemoryRouter><EngramHistory snapshot={snapshot} /></MemoryRouter>);

    expect(await screen.findByText("retained-memory")).toBeInTheDocument();
    emitCoordinatorUpdate();

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Run history could not be updated: coordinator unavailable",
      );
    }, { timeout: 1_500 });
    expect(screen.getByText("retained-memory")).toBeInTheDocument();
  });
});
