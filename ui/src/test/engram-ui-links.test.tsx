/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  EngramCoordinatorSnapshot,
  EngramQueueItem,
} from "@/gateway/engramCoordinatorApi";
import type { MemorySystemSettings } from "@/monitors/memory-systems";

const state = vi.hoisted(() => ({
  gateway: {
    on: vi.fn(() => vi.fn()),
    request: vi.fn(),
  },
  listQueue: vi.fn(),
  updateSettings: vi.fn(),
  openWithPrompt: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));

vi.mock("@/gateway/engramCoordinatorApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/gateway/engramCoordinatorApi")>();
  return {
    ...actual,
    listEngramQueue: state.listQueue,
    updateEngramCoordinatorSettings: state.updateSettings,
  };
});

vi.mock("sonner", () => ({
  toast: { success: state.toastSuccess, error: state.toastError },
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useSiteAssist: () => ({
    activeDefinition: { prompts: [] },
    openWithPrompt: state.openWithPrompt,
  }),
}));

import { EngramOverview } from "@/components/engram/EngramOverview";
import { GatewayContext } from "@/gateway/store";
import { SleepEditor } from "@/pages/Memories";

const queueItem: EngramQueueItem = {
  id: "queue-1",
  slug: "travel-memory",
  triggerKind: "automatic",
  reason: "files",
  priority: 1,
  status: "running",
  queuedAt: Date.now(),
  notBeforeAt: Date.now(),
  startedAt: Date.now(),
  sessionKey: "agent:engram:sleep:travel-memory:queue-1",
  agentRunId: "run-1",
  pendingSnapshot: ["inbox/trip.md"],
  lastError: null,
  attempts: 1,
  leaseOwner: "coordinator-1",
  leaseExpiresAt: null,
  lastCheckpointAt: null,
  nextHealthCheckAt: Date.now() + 600_000,
  healthCheckDeadline: null,
  updatedAt: Date.now(),
};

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
  activeCount: 1,
  queuedCount: 0,
  lastScanAt: Date.now(),
  nextScanAt: Date.now() + 60_000,
  memorySpaces: { items: [], total: 0, hasMore: false, limit: 200, offset: 0 },
};

const memorySettings: MemorySystemSettings = {
  sleep: { threshold_files: 15, threshold_minutes: 2_880, enabled: true },
  memory_write_skill: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  state.listQueue.mockResolvedValue({
    items: [queueItem],
    total: 1,
    hasMore: false,
    limit: 100,
    offset: 0,
  });
  state.updateSettings.mockResolvedValue(undefined);
});

describe("Engram UI links", () => {
  it("links an active sleep run to its Memory Space page", async () => {
    render(
      <MemoryRouter>
        <EngramOverview snapshot={snapshot} refresh={vi.fn()} />
      </MemoryRouter>,
    );

    expect(await screen.findByRole("link", { name: "travel-memory" })).toHaveAttribute(
      "href",
      "/manage/memories/travel-memory",
    );
  });

  it("shows a paused Memory Space with why and until when, and does not offer to queue it (#775)", async () => {
    const until = Date.now() + 86_400_000;
    const space = {
      slug: "legal-memory",
      title: "Legal memory",
      sleepEnabled: true,
      thresholdFiles: 15,
      thresholdMinutes: 2_880,
      discoveredAt: null,
      lastSleepAt: null,
      lastStartedAt: null,
      faultAt: "2026-09-24T09:00:00.000Z",
      faultReason: "The workspace guard rejected memory/library/inbox.",
      faultScope: "memory_space" as const,
      faultPermanence: "transient" as const,
      faultCategory: "target_access",
      faultCode: "library_deposit_route_rejected",
      cooldownUntil: until,
      parkSignature: "target_access/library_deposit_route_rejected",
      parkedAt: Date.now(),
      consecutiveParks: 1,
      successfulRunsSinceCleanup: 0,
      lastCleanupAttemptAt: null,
      lastCleanupCompletedAt: null,
      queueStatus: null,
    };
    const awake = { ...space, slug: "travel-memory", title: "Travel memory", cooldownUntil: null, parkSignature: null };
    render(
      <MemoryRouter>
        <EngramOverview
          snapshot={{
            ...snapshot,
            memorySpaces: { items: [space, awake], total: 2, hasMore: false, limit: 200, offset: 0 },
          }}
          refresh={vi.fn()}
        />
      </MemoryRouter>,
    );

    // The queue's row for travel-memory takes its title too, so the Memory Spaces section is the one to read.
    await screen.findByRole("link", { name: "Legal memory" });
    const spaces = screen.getByRole("region", { name: "Memory Spaces" });
    const row = within(spaces).getByRole("link", { name: "Legal memory" }).closest("[data-engram-space]") as HTMLElement;
    expect(within(row).getByText(/^Paused until /)).toBeInTheDocument();
    expect(
      within(row).getByText(/Failed with target_access\/library_deposit_route_rejected\. Resume it early on Settings\./),
    ).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: /Queue now/ })).toBeDisabled();

    const awakeRow = within(spaces).getByRole("link", { name: "Travel memory" }).closest("[data-engram-space]") as HTMLElement;
    expect(within(awakeRow).queryByText(/^Paused until /)).not.toBeInTheDocument();
    expect(within(awakeRow).getByRole("button", { name: /Queue now/ })).toBeEnabled();
  });

  it("warns before durably overriding a low-capacity pause", async () => {
    const refresh = vi.fn();
    const lowCapacitySnapshot: EngramCoordinatorSnapshot = {
      ...snapshot,
      pause: {
        paused: true,
        code: "low_capacity",
        reason: "Every metered account is inside the Engram reserve.",
      },
    };
    render(
      <MemoryRouter>
        <EngramOverview snapshot={lowCapacitySnapshot} refresh={refresh} />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Resume anyway" }));
    const dialog = screen.getByRole("alertdialog", {
      name: "Resume Engram despite low model capacity?",
    });
    expect(dialog).toHaveTextContent(
      "This switches off the low-capacity safeguard for every Memory Space.",
    );
    expect(dialog).toHaveTextContent(
      "The safeguard stays off until you switch it back on in Engram Settings.",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep paused" }));
    expect(state.updateSettings).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Resume anyway" }));
    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Resume anyway",
      }),
    );

    await waitFor(() => {
      expect(state.updateSettings).toHaveBeenCalledWith(state.gateway, {
        pauseOnLowCapacity: false,
      });
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(state.toastSuccess).toHaveBeenCalledWith(
      "Low-capacity pause switched off. Queued runs can start.",
    );
  });

  it.each(["provider_unavailable", "startup_grace", "resource_pressure"] as const)(
    "does not offer the low-capacity override during %s",
    async (code) => {
      render(
        <MemoryRouter>
          <EngramOverview
            snapshot={{
              ...snapshot,
              pause: { paused: true, code, reason: "Another pause contract." },
            }}
            refresh={vi.fn()}
          />
        </MemoryRouter>,
      );

      await screen.findByRole("link", { name: "travel-memory" });
      expect(screen.queryByRole("button", { name: "Resume anyway" })).not.toBeInTheDocument();
    },
  );

  it("does not offer the override when the low-capacity safeguard is already off", async () => {
    render(
      <MemoryRouter>
        <EngramOverview
          snapshot={{
            ...snapshot,
            settings: { ...snapshot.settings, pauseOnLowCapacity: false },
            pause: { paused: true, code: "low_capacity", reason: "Capacity is low." },
          }}
          refresh={vi.fn()}
        />
      </MemoryRouter>,
    );

    await screen.findByRole("link", { name: "travel-memory" });
    expect(screen.queryByRole("button", { name: "Resume anyway" })).not.toBeInTheDocument();
  });

  it("reports a failed low-capacity override without refreshing", async () => {
    state.updateSettings.mockRejectedValueOnce(new Error("permission denied"));
    const refresh = vi.fn();
    render(
      <MemoryRouter>
        <EngramOverview
          snapshot={{
            ...snapshot,
            pause: { paused: true, code: "low_capacity", reason: "Capacity is low." },
          }}
          refresh={refresh}
        />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Resume anyway" }));
    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Resume anyway",
      }),
    );

    await waitFor(() => {
      expect(state.toastError).toHaveBeenCalledWith(
        "Could not resume Engram: permission denied",
        { duration: Infinity },
      );
    });
    expect(refresh).not.toHaveBeenCalled();
  });

  it("opens Site Assist from the Memory Space sleep explanation", () => {
    render(
      <GatewayContext.Provider value={state.gateway as never}>
        <SleepEditor
          slug="travel-memory"
          settings={memorySettings}
          inboxCount={2}
          sleepRunning={false}
          sleepSessionKey={null}
          lastSleepAt={null}
          sleepFaultAt={null}
          sleepFaultReason={null}
        />
      </GatewayContext.Provider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "How sleep works" }));

    expect(screen.getByLabelText("When inbox has at least")).toHaveValue(15);
    expect(screen.getByLabelText("…or every")).toHaveValue(48);
    expect(screen.getByText("hours")).toBeInTheDocument();
    expect(screen.getByText(/Starts for the same Memory Space/)).toHaveTextContent(
      "Starts for the same Memory Space remain at least one hour apart. The coordinator starts up to its configured limit and queues extra runs.",
    );
    // The button appends its "what can you do about it" close, so the page's
    // own question is a prefix rather than the whole prompt.
    expect(state.openWithPrompt).toHaveBeenCalledWith(
      expect.stringContaining(
        "Explain how sleep works for the travel-memory Memory Space, including when it runs and what its safety controls mean.",
      ),
      undefined,
    );
  });

  it("stacks the sleep explanation sentence above the How sleep works button with a gap", () => {
    render(
      <GatewayContext.Provider value={state.gateway as never}>
        <SleepEditor
          slug="travel-memory"
          settings={memorySettings}
          inboxCount={2}
          sleepRunning={false}
          sleepSessionKey={null}
          lastSleepAt={null}
          sleepFaultAt={null}
          sleepFaultReason={null}
        />
      </GatewayContext.Provider>,
    );

    const button = screen.getByRole("button", { name: "How sleep works" });
    const callout = button.closest("blockquote");
    expect(callout).not.toBeNull();
    expect(callout).toHaveClass("flex", "flex-col", "items-start", "gap-2");
    const sentence = callout!.querySelector("p");
    expect(sentence).not.toBeNull();
    expect(sentence).toHaveTextContent(
      "Sleep tidies this memory. It reads new entries from the inbox and files them into the right places.",
    );
  });
});
