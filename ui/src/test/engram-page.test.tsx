/** @vitest-environment jsdom */

import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EngramCoordinatorSnapshot } from "@/gateway/engramCoordinatorApi";

/**
 * The Engram page (Admin › Memory, /admin/engram), redesigned on 2026-11-15
 * with the UI dev-skills: every tab has one frame (the tab strip, a header
 * titled Engram with the tab's own line and one Refresh), the coordinator's
 * state is said in one word, and the page's loading, failed and not-available
 * states each say so instead of a spinner or a bare error.
 */
const state = vi.hoisted(() => ({
  coordinator: {
    data: null as EngramCoordinatorSnapshot | null,
    loading: false,
    error: null as string | null,
    capable: true as boolean | null,
    refresh: vi.fn(),
  },
  listQueue: vi.fn(),
  listRuns: vi.fn(),
  // One client for every render, as the app's context gives: a new one each render would read the queue in a loop.
  gateway: { on: () => () => {}, request: () => Promise.resolve({ ok: true, payload: {} }) },
}));

vi.mock("@/hooks/useEngramCoordinator", () => ({ useEngramCoordinator: () => state.coordinator }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));
vi.mock("@/gateway/engramCoordinatorApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/engramCoordinatorApi")>()),
  listEngramQueue: state.listQueue,
  listEngramRuns: state.listRuns,
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinitions: () => undefined }));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import EngramCoordinator from "@/pages/EngramCoordinator";

function snapshot(patch: Partial<EngramCoordinatorSnapshot["settings"]> = {}): EngramCoordinatorSnapshot {
  const settings = {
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
    updatedAt: "2026-11-15T09:00:00.000Z",
    ...patch,
  };
  return {
    settings,
    circuit: settings,
    pause: settings.circuitDisabledAt === null ? { paused: false, code: null, reason: null } : { paused: true, code: "circuit_disabled", reason: "Locked" },
    activeCount: 0,
    queuedCount: 0,
    lastScanAt: null,
    nextScanAt: null,
    memorySpaces: { items: [], total: 0, hasMore: false, limit: 200, offset: 0 },
  };
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <EngramCoordinator />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  state.coordinator = { data: snapshot(), loading: false, error: null, capable: true, refresh: vi.fn() };
  state.listQueue.mockReset().mockResolvedValue({ items: [], total: 0, hasMore: false, limit: 200, offset: 0 });
  state.listRuns.mockReset().mockResolvedValue({ items: [], total: 0, hasMore: false, limit: 40, offset: 0, daily: [] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the Engram page", () => {
  it.each([
    ["/admin/engram", "Overview", /^Engram sorts each Memory Space's new notes into its long-term memory/],
    ["/admin/engram/history", "History", /^Every sleep run Engram has finished/],
    ["/admin/engram/settings", "Settings", /^When Engram lets a Memory Space sleep/],
  ])("is titled Engram on %s, with that tab's own line and one Refresh", async (path, tab, line) => {
    renderAt(path);
    expect(screen.getByRole("heading", { level: 1, name: "Engram" })).toBeInTheDocument();
    expect(screen.getByText(line)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: tab })).toHaveAttribute("aria-current", "page");
    expect(screen.getAllByRole("button", { name: "Refresh" })).toHaveLength(1);
    await act(async () => {});
  });

  it("Refresh reads the coordinator and the queue again", async () => {
    renderAt("/admin/engram");
    await screen.findByText("Nothing is sleeping or waiting");
    expect(state.listQueue).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(state.coordinator.refresh).toHaveBeenCalledTimes(1);
    await act(async () => {});
    expect(state.listQueue).toHaveBeenCalledTimes(2);
  });

  it("says the coordinator's state in one word", async () => {
    const { unmount } = renderAt("/admin/engram");
    const status = screen.getByRole("region", { name: "Status" });
    expect(within(status).getByText("Running")).toBeInTheDocument();
    await act(async () => {});
    unmount();

    state.coordinator = { ...state.coordinator, data: snapshot({ circuitDisabledAt: Date.now(), consecutiveFailures: 7 }) };
    renderAt("/admin/engram");
    expect(within(screen.getByRole("region", { name: "Status" })).getByText("Safety-locked")).toBeInTheDocument();
    await act(async () => {});
  });

  it("says in the card's words that a check failed, with the raw error under them and one next check on the page", async () => {
    const nextTryAt = Date.now() + 10 * 60_000;
    const reason = "Engram Memory Space inventory scan failed: Engram Memory Space inventory scan timed out after 30000ms";
    state.coordinator = {
      ...state.coordinator,
      data: {
        ...snapshot(),
        nextScanAt: nextTryAt - 5 * 60_000,
        pause: { paused: true, code: "runtime_unavailable", reason, check: { state: "slow", nextTryAt, running: false } },
      },
    };
    renderAt("/admin/engram");

    expect(screen.getByText("Arc's memory check is running late")).toBeInTheDocument();
    expect(screen.getByText(/^Checking your Memory Spaces took too long\. Arc will try again at .+ Memory search doesn't use this check\.$/)).toBeInTheDocument();
    expect(screen.getByText(reason)).toBeInTheDocument();
    expect(screen.queryByText("New runs are paused")).toBeNull();
    expect(within(screen.getByRole("region", { name: "Status" })).getByText("in 10 minutes")).toBeInTheDocument();
    await act(async () => {});
  });

  it.each([
    ["none is planned", { nextTryAt: null, running: false }, "Not planned", "No check is scheduled"],
    ["one runs with no next time", { nextTryAt: null, running: true }, "Now", "Checking again"],
    ["one runs at its time", { nextTryAt: Date.now() - 1_000, running: true }, "Now", "Checking again"],
  ])("says so under Next check, after a failed check, when %s", async (_case, check, value, detail) => {
    state.coordinator = {
      ...state.coordinator,
      data: {
        ...snapshot(),
        nextScanAt: Date.now() + 5 * 60_000,
        pause: {
          paused: true,
          code: "runtime_unavailable",
          reason: "Engram Memory Space inventory scan failed: provider registry unavailable.",
          check: { state: "failing", ...check },
        },
      },
    };
    renderAt("/admin/engram");

    const nextCheck = within(screen.getByRole("region", { name: "Status" })).getByText("Next check").parentElement;
    expect(nextCheck).toHaveTextContent(new RegExp(`^Next check${value}${detail}$`));
    await act(async () => {});
  });

  it("shows nothing at once on a first load, then a skeleton after 300 ms", () => {
    vi.useFakeTimers();
    state.coordinator = { ...state.coordinator, data: null, loading: true };
    renderAt("/admin/engram");
    expect(screen.queryByLabelText("Loading Engram")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(screen.getByLabelText("Loading Engram")).toBeInTheDocument();
  });

  it("offers Try again when the first read fails", () => {
    state.coordinator = { ...state.coordinator, data: null, error: "The gateway did not answer in time." };
    renderAt("/admin/engram");
    expect(screen.getByText("Could not read Engram's state")).toBeInTheDocument();
    expect(screen.getByText("The gateway did not answer in time.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(state.coordinator.refresh).toHaveBeenCalledTimes(1);
  });

  it("says when this runtime has no Engram, with nothing to refresh", () => {
    state.coordinator = { ...state.coordinator, data: null, capable: false };
    renderAt("/admin/engram/settings");
    expect(screen.getByText("Engram is not available here")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
  });
});
