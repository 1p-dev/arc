/** @vitest-environment jsdom */

import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { EngramCoordinatorSnapshot } from "@/gateway/engramCoordinatorApi";

const state = vi.hoisted(() => ({
  data: null as EngramCoordinatorSnapshot | null,
  error: null as string | null,
}));

vi.mock("@/hooks/useEngramCoordinator", () => ({
  useEngramCoordinator: () => ({
    data: state.data,
    capable: true,
    loading: false,
    error: state.error,
    refresh: vi.fn(),
  }),
}));

import { EngramCoordinatorAlert } from "@/components/dashboard/EngramCoordinatorAlert";

function snapshot(overrides: Partial<EngramCoordinatorSnapshot["settings"]> = {}): EngramCoordinatorSnapshot {
  const settings: EngramCoordinatorSnapshot["settings"] = {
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
    ...overrides,
  };
  return {
    settings,
    circuit: {
      cooldownUntil: settings.cooldownUntil,
      consecutiveFailures: settings.consecutiveFailures,
      lastFailureAt: settings.lastFailureAt,
      lastFailureReason: settings.lastFailureReason,
      circuitDisabledAt: settings.circuitDisabledAt,
      circuitDisabledReason: settings.circuitDisabledReason,
      probationAfterAt: settings.probationAfterAt,
    },
    pause: { paused: false, code: null, reason: null },
    activeCount: 0,
    queuedCount: 0,
    lastScanAt: null,
    nextScanAt: null,
    memorySpaces: { items: [], total: 0, hasMore: false, limit: 1, offset: 0 },
  };
}

describe("EngramCoordinatorAlert", () => {
  beforeEach(() => {
    state.data = snapshot();
    state.error = null;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("stays hidden while the coordinator is healthy", () => {
    const { container } = render(<MemoryRouter><EngramCoordinatorAlert /></MemoryRouter>);
    expect(container).toBeEmptyDOMElement();
  });

  it("surfaces a global safety cooldown on the dashboard", () => {
    const cooldownUntil = Date.now() + 60_000;
    state.data = {
      ...snapshot({ cooldownUntil, consecutiveFailures: 1, lastFailureReason: "No checkpoint arrived." }),
      pause: { paused: true, code: "cooldown", reason: "Safety cooldown" },
    };
    render(<MemoryRouter><EngramCoordinatorAlert /></MemoryRouter>);

    expect(screen.getByRole("alert", { name: "Engram coordinator status" })).toHaveTextContent("Engram is in safety cooldown");
    expect(screen.getByText("No checkpoint arrived.")).toBeInTheDocument();
    expect(screen.getByRole("link")).toHaveAttribute("href", "/admin/engram");
  });

  // Clearing the cooldown deliberately keeps the failure streak ("It does not
  // reset the failure streak", per the confirm dialog), so the streak must not
  // be what raises the banner -- otherwise the operator clears the cooldown and
  // is left with an un-dismissable "Engram needs attention" and no control that
  // can clear it. Observed live on mai: enabled, no cooldown, no circuit lock,
  // consecutive_failures = 2.
  it("clears once the operator clears the cooldown, even with a failure streak", () => {
    state.data = snapshot({
      cooldownUntil: null,
      consecutiveFailures: 2,
      lastFailureReason: "Engram run missed its health-check deadline",
    });
    const { container } = render(<MemoryRouter><EngramCoordinatorAlert /></MemoryRouter>);
    expect(container).toBeEmptyDOMElement();
  });

  it("still surfaces a lapsed cooldown that the coordinator reports as paused", () => {
    state.data = {
      ...snapshot({ cooldownUntil: null, consecutiveFailures: 2 }),
      pause: { paused: true, code: "cooldown", reason: "Safety cooldown" },
    };
    render(<MemoryRouter><EngramCoordinatorAlert /></MemoryRouter>);
    expect(screen.getByRole("alert", { name: "Engram coordinator status" }))
      .toHaveTextContent("Engram is in safety cooldown");
  });

  const REASON = "Engram Memory Space inventory scan failed: provider registry unavailable.";
  // 02:54 in the reader's own zone and clock, whatever they are.
  const NOW = Date.parse("2026-12-22T01:52:00.000Z");
  const NEXT = NOW + 2 * 60_000;
  const clock = (at: number) => new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(at);

  function failedCheck(check: Partial<NonNullable<EngramCoordinatorSnapshot["pause"]["check"]>>) {
    vi.useFakeTimers({ now: NOW });
    state.data = {
      ...snapshot(),
      pause: {
        paused: true,
        code: "runtime_unavailable",
        reason: REASON,
        check: { state: "slow", nextTryAt: NEXT, running: false, ...check },
      },
    };
    return render(<MemoryRouter><EngramCoordinatorAlert /></MemoryRouter>);
  }

  it.each([
    [
      "a slow check",
      {},
      "Arc's memory check is running late",
      `Checking your Memory Spaces took too long. Arc will try again at ${clock(NEXT)}. New memory sleep runs wait until the check succeeds. Memory search doesn't use this check.`,
      false,
    ],
    [
      "another failure, or an hour of them",
      { state: "failing" as const },
      "Arc can't check your Memory Spaces",
      `New memory sleep runs are paused, and Arc keeps trying. Next try at ${clock(NEXT)}. Memory search doesn't use this check.`,
      true,
    ],
    [
      "no next try set",
      { nextTryAt: null },
      "Arc's memory check is running late",
      "Checking your Memory Spaces took too long. New memory sleep runs wait until the check succeeds. Memory search doesn't use this check.",
      false,
    ],
    [
      "another failure with no next try set",
      { state: "failing" as const, nextTryAt: null },
      "Arc can't check your Memory Spaces",
      "New memory sleep runs are paused. Memory search doesn't use this check.",
      true,
    ],
    [
      "another failure with no next try set and a try under way",
      { state: "failing" as const, nextTryAt: null, running: true },
      "Arc can't check your Memory Spaces",
      "New memory sleep runs are paused, and Arc keeps trying. Arc is checking again now. Memory search doesn't use this check.",
      true,
    ],
    [
      "a next try whose time has passed",
      { state: "failing" as const, nextTryAt: NOW - 1 },
      "Arc can't check your Memory Spaces",
      "New memory sleep runs are paused, and Arc keeps trying. Memory search doesn't use this check.",
      true,
    ],
    [
      "a try under way",
      { running: true },
      "Arc's memory check is running late",
      "Checking your Memory Spaces took too long. Arc is checking again now. New memory sleep runs wait until the check succeeds. Memory search doesn't use this check.",
      false,
    ],
  ])("says what is true of %s", (_case, check, title, text, showsError) => {
    failedCheck(check);

    const card = screen.getByRole("alert", { name: "Engram coordinator status" });
    expect(card).toHaveTextContent(title);
    expect(card).not.toHaveTextContent("Engram runtime is unavailable");
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryAllByText(REASON)).toHaveLength(showsError ? 1 : 0);
  });

  it("drops the time when it passes with nothing new from the runtime", () => {
    failedCheck({});
    expect(screen.getByText(/Arc will try again at/)).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(3 * 60_000);
    });
    expect(screen.queryByText(/Arc will try again at/)).toBeNull();
    expect(screen.getByText(/New memory sleep runs wait/)).toBeInTheDocument();
  });

  it("clears after a check succeeds", () => {
    const { rerender, container } = failedCheck({});
    state.data = snapshot();
    rerender(<MemoryRouter><EngramCoordinatorAlert /></MemoryRouter>);
    expect(container).toBeEmptyDOMElement();
  });

  it("says the runtime is unavailable when Engram itself cannot run, with its reason", () => {
    state.data = {
      ...snapshot(),
      pause: {
        paused: true,
        code: "runtime_unavailable",
        reason: "Engram runtime is unavailable: no adapter is registered.",
      },
    };
    render(<MemoryRouter><EngramCoordinatorAlert /></MemoryRouter>);

    expect(screen.getByRole("alert", { name: "Engram coordinator status" })).toHaveTextContent(
      "Engram runtime is unavailable",
    );
    expect(
      screen.getByText(
        "Engram runtime is unavailable: no adapter is registered.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("link")).toHaveAttribute("href", "/admin/engram");
  });

  it("distinguishes the seven-failure safety lock from a normal Memory Space fault", () => {
    state.data = snapshot({
      enabled: false,
      consecutiveFailures: 7,
      circuitDisabledAt: Date.now(),
      circuitDisabledReason: "Seven consecutive Engram runs failed.",
    });
    render(<MemoryRouter><EngramCoordinatorAlert /></MemoryRouter>);

    expect(screen.getByRole("alert", { name: "Engram coordinator status" })).toHaveTextContent("Engram is safety-locked");
    expect(screen.getByText(/explicitly re-enable Engram/)).toBeInTheDocument();
  });

  it("surfaces a failed refresh even when a stale healthy snapshot remains", () => {
    state.error = "Runtime request failed.";
    render(<MemoryRouter><EngramCoordinatorAlert /></MemoryRouter>);

    expect(screen.getByRole("alert", { name: "Engram coordinator status" })).toHaveTextContent("Engram status is unavailable");
    expect(screen.getByText("Runtime request failed.")).toBeInTheDocument();
  });
});
