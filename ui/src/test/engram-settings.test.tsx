/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { EngramCoordinatorSnapshot } from "@/gateway/engramCoordinatorApi";

vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ request: vi.fn() }) }));

import { EngramSettings } from "@/components/engram/EngramSettings";
import { engramTabForPath } from "@/lib/engram-route";

const snapshot: EngramCoordinatorSnapshot = {
  settings: {
    enabled: false,
    operatorPaused: false,
    maxConcurrent: 2,
    scanIntervalSeconds: 60,
    minStartIntervalMinutes: 60,
    healthCheckIntervalMinutes: 10,
    healthReplyMinutes: 5,
    pauseOnResourcePressure: true,
    pauseOnLowCapacity: true,
    capacityReservePercent: 10,
    cooldownUntil: Date.now() + 86_400_000,
    consecutiveFailures: 7,
    lastFailureAt: Date.now(),
    lastFailureReason: "The run ended without verified completion.",
    circuitDisabledAt: Date.now(),
    circuitDisabledReason: "Seven consecutive Engram runs failed.",
    probationAfterAt: Date.now(),
    updatedAt: "2026-07-21T12:00:00.000Z",
  },
  circuit: {
    cooldownUntil: Date.now() + 86_400_000,
    consecutiveFailures: 7,
    lastFailureAt: Date.now(),
    lastFailureReason: "The run ended without verified completion.",
    circuitDisabledAt: Date.now(),
    circuitDisabledReason: "Seven consecutive Engram runs failed.",
    probationAfterAt: Date.now(),
  },
  pause: { paused: true, code: "circuit_disabled", reason: "Safety locked" },
  activeCount: 0,
  queuedCount: 0,
  lastScanAt: null,
  nextScanAt: null,
  memorySpaces: {
    items: [
      {
        slug: "travel-memory",
        title: "Travel memory",
        sleepEnabled: false,
        thresholdFiles: 10,
        thresholdMinutes: 120,
        discoveredAt: null,
        lastSleepAt: null,
        lastStartedAt: null,
        faultAt: "2026-07-21T11:00:00.000Z",
        faultReason: "The inbox could not be moved.",
        faultScope: "memory_space",
        faultPermanence: "permanent",
        faultCategory: "target_access",
        faultCode: "memory_target_unavailable",
        successfulRunsSinceCleanup: 0,
        lastCleanupAttemptAt: null,
        lastCleanupCompletedAt: null,
        queueStatus: null,
      },
    ],
    total: 1,
    hasMore: false,
    limit: 200,
    offset: 0,
  },
};

describe("Engram settings", () => {
  it("uses URL path tabs", () => {
    expect(engramTabForPath("/manage/engram")).toBe("overview");
    expect(engramTabForPath("/manage/engram/history")).toBe("history");
    expect(engramTabForPath("/manage/engram/settings")).toBe("settings");
  });

  it("shows the fixed health watchdog and operator-only re-enable control without a run limit", () => {
    render(
      <MemoryRouter>
        <EngramSettings snapshot={snapshot} refresh={vi.fn()} />
      </MemoryRouter>,
    );

    expect(screen.getByText("Health watchdog")).toBeInTheDocument();
    expect(screen.getByText("10 + 5 min")).toBeInTheDocument();
    expect(screen.queryByLabelText("Health check interval")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Health reply window")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Re-enable Engram" })).toBeInTheDocument();
    expect(screen.queryByText(/run timeout/i)).not.toBeInTheDocument();
    expect(
      screen.getByText(
        /Sleep was switched off automatically\. Review the fault before re-enabling it\./,
      ),
    ).toBeInTheDocument();
  });

  it("warns before browser unload or link navigation when global settings are dirty", () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(
      <MemoryRouter>
        <EngramSettings snapshot={snapshot} refresh={vi.fn()} />
      </MemoryRouter>,
    );

    fireEvent.change(screen.getByLabelText("Maximum concurrent runs"), { target: { value: "3" } });

    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);

    const navigation = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    screen.getByRole("link", { name: /Open agent/ }).dispatchEvent(navigation);
    expect(confirm).toHaveBeenCalledWith(
      "You have unsaved Engram settings. Leave this page and discard them?",
    );
    expect(navigation.defaultPrevented).toBe(true);
    confirm.mockRestore();
  });

  it("keeps a dirty Memory Space draft mounted while filtering and keeps the unload warning active", () => {
    render(
      <MemoryRouter>
        <EngramSettings snapshot={snapshot} refresh={vi.fn()} />
      </MemoryRouter>,
    );

    const files = screen.getByLabelText("Files");
    fireEvent.change(files, { target: { value: "12" } });
    fireEvent.change(screen.getByLabelText("Find a Memory Space"), {
      target: { value: "no-match" },
    });

    expect(screen.getByText("No Memory Spaces match this search.")).toBeInTheDocument();
    expect(files).toHaveValue(12);
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
  });

  it("marks invalid ranges and focuses the first invalid field when save is attempted", () => {
    render(
      <MemoryRouter>
        <EngramSettings snapshot={snapshot} refresh={vi.fn()} />
      </MemoryRouter>,
    );

    const concurrency = screen.getByLabelText("Maximum concurrent runs");
    fireEvent.change(concurrency, { target: { value: "9" } });
    expect(concurrency).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText("Enter a whole number from 1 to 8.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(concurrency).toHaveFocus();

    const files = screen.getByLabelText("Files");
    fireEvent.change(files, { target: { value: "0" } });
    expect(files).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText("Enter 1 to 1,000,000 files.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));
    expect(files).toHaveFocus();
  });
});
