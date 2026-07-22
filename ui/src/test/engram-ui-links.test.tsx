/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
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
  openWithPrompt: vi.fn(),
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));

vi.mock("@/gateway/engramCoordinatorApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/gateway/engramCoordinatorApi")>();
  return { ...actual, listEngramQueue: state.listQueue };
});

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

    fireEvent.click(screen.getByRole("button", { name: "Ask your agent for more information" }));

    expect(screen.getByLabelText("When inbox has at least")).toHaveValue(15);
    expect(screen.getByLabelText("…or every")).toHaveValue(48);
    expect(screen.getByText("hours")).toBeInTheDocument();
    expect(screen.getByText(/Starts for the same Memory Space/)).toHaveTextContent(
      "Starts for the same Memory Space remain at least one hour apart. The coordinator starts up to its configured limit and queues extra runs.",
    );
    expect(state.openWithPrompt).toHaveBeenCalledWith(
      "Explain how sleep works for the travel-memory Memory Space, including when it runs and what its safety controls mean.",
      undefined,
    );
  });
});
