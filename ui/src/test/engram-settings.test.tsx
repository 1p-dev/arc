/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { EngramCoordinatorSnapshot } from "@/gateway/engramCoordinatorApi";

const gateway = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway }));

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
    expect(engramTabForPath("/admin/engram")).toBe("overview");
    expect(engramTabForPath("/admin/engram/history")).toBe("history");
    expect(engramTabForPath("/admin/engram/settings")).toBe("settings");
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

  it("lists each paused Memory Space with why and until when, and resumes one on confirmation (#775)", async () => {
    gateway.request.mockReset().mockResolvedValue({ ok: true, payload: {} });
    const refresh = vi.fn();
    const until = Date.now() + 2 * 86_400_000;
    const base = snapshot.memorySpaces.items[0];
    const paused: EngramCoordinatorSnapshot = {
      ...snapshot,
      memorySpaces: {
        ...snapshot.memorySpaces,
        items: [
          base,
          {
            ...base,
            slug: "legal-memory",
            title: "Legal memory",
            sleepEnabled: true,
            faultScope: "memory_space",
            faultPermanence: "transient",
            cooldownUntil: until,
            parkSignature: "target_access/library_deposit_route_rejected",
            parkedAt: Date.now(),
            consecutiveParks: 3,
          },
          {
            ...base,
            slug: "lapsed-memory",
            title: "Lapsed memory",
            sleepEnabled: true,
            // Its pause has passed; the runtime sends no event when it does.
            cooldownUntil: Date.now() - 1_000,
            parkSignature: "completion/completion_unverified",
            consecutiveParks: 1,
          },
        ],
        total: 3,
      },
    };
    render(
      <MemoryRouter>
        <EngramSettings snapshot={paused} refresh={refresh} />
      </MemoryRouter>,
    );

    const list = screen.getByRole("list", { name: "Paused Memory Spaces" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(within(list).getByRole("link", { name: "Legal memory" })).toBeInTheDocument();
    expect(
      within(list).getByText(
        /Failed with target_access\/library_deposit_route_rejected\. 3 failures in a row, so it waits longer each time\./,
      ),
    ).toBeInTheDocument();
    expect(within(list).queryByText("Lapsed memory")).not.toBeInTheDocument();
    // The global clear stays, and still clears everything.
    expect(screen.getByRole("button", { name: "Clear cooldown" })).toBeInTheDocument();

    fireEvent.click(within(list).getByRole("button", { name: "Resume Legal memory now" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Engram's safety cooldown still applies until it is cleared.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Resume now" }));

    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(gateway.request).toHaveBeenCalledTimes(1);
    expect(gateway.request).toHaveBeenCalledWith("engram.memory.cooldown.clear", { slug: "legal-memory" });
  });

  it("says when no Memory Space is paused on its own", () => {
    render(
      <MemoryRouter>
        <EngramSettings snapshot={snapshot} refresh={vi.fn()} />
      </MemoryRouter>,
    );

    expect(screen.getByText("No Memory Space is paused on its own.")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Paused Memory Spaces" })).not.toBeInTheDocument();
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
