/** @vitest-environment jsdom */

import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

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
    expect(screen.getByRole("link")).toHaveAttribute("href", "/manage/engram");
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

  it("surfaces a runtime-unavailable pause and its inventory failure reason", () => {
    state.data = {
      ...snapshot(),
      pause: {
        paused: true,
        code: "runtime_unavailable",
        reason: "Engram Memory Space inventory scan failed: provider registry unavailable.",
      },
    };
    render(<MemoryRouter><EngramCoordinatorAlert /></MemoryRouter>);

    expect(screen.getByRole("alert", { name: "Engram coordinator status" })).toHaveTextContent(
      "Engram runtime is unavailable",
    );
    expect(
      screen.getByText(
        "Engram Memory Space inventory scan failed: provider registry unavailable.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("link")).toHaveAttribute("href", "/manage/engram");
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
    state.error = "Gateway request failed.";
    render(<MemoryRouter><EngramCoordinatorAlert /></MemoryRouter>);

    expect(screen.getByRole("alert", { name: "Engram coordinator status" })).toHaveTextContent("Engram status is unavailable");
    expect(screen.getByText("Gateway request failed.")).toBeInTheDocument();
  });
});
