/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  EngramCoordinatorSnapshot,
  EngramMemorySpaceSnapshot,
  EngramQueueItem,
  EngramRun,
} from "@/gateway/engramCoordinatorApi";

const mocks = vi.hoisted(() => ({
  gateway: { on: vi.fn(() => vi.fn()), request: vi.fn() },
  listQueue: vi.fn(),
  listRuns: vi.fn(),
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => mocks.gateway }));
vi.mock("@/gateway/engramCoordinatorApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/engramCoordinatorApi")>()),
  listEngramQueue: mocks.listQueue,
  listEngramRuns: mocks.listRuns,
}));

import { EngramHistory } from "@/components/engram/EngramHistory";
import { EngramOverview } from "@/components/engram/EngramOverview";
import { EngramSection } from "@/components/engram/EngramPrimitives";
import { EngramSettings } from "@/components/engram/EngramSettings";

function space(slug: string, title: string): EngramMemorySpaceSnapshot {
  return {
    slug,
    title,
    sleepEnabled: true,
    thresholdFiles: 10,
    thresholdMinutes: 120,
    discoveredAt: null,
    lastSleepAt: null,
    lastStartedAt: null,
    faultAt: null,
    faultReason: null,
    faultScope: null,
    faultPermanence: null,
    faultCategory: null,
    faultCode: null,
    successfulRunsSinceCleanup: 0,
    lastCleanupAttemptAt: null,
    lastCleanupCompletedAt: null,
    queueStatus: null,
  };
}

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
    items: [space("travel-memory", "Travel memory"), space("work-notes", "Work notes")],
    total: 2,
    hasMore: false,
    limit: 200,
    offset: 0,
  },
};

const queued: EngramQueueItem = {
  id: "queue-1",
  slug: "travel-memory",
  triggerKind: "automatic",
  reason: "files",
  priority: 1,
  status: "queued",
  queuedAt: 1_753_097_000_000,
  notBeforeAt: 1_753_097_000_000,
  startedAt: null,
  sessionKey: null,
  agentRunId: null,
  pendingSnapshot: ["inbox/trip.md"],
  lastError: null,
  attempts: 0,
  leaseOwner: null,
  leaseExpiresAt: null,
  lastCheckpointAt: null,
  nextHealthCheckAt: null,
  healthCheckDeadline: null,
  updatedAt: 1_753_097_000_000,
};

function run(id: string): EngramRun {
  return {
    id,
    queueId: null,
    slug: "travel-memory",
    triggerKind: "automatic",
    reason: "files",
    status: "completed",
    queuedAt: 1_753_097_000_000,
    startedAt: 1_753_097_100_000,
    finishedAt: 1_753_097_160_000,
    durationMs: 60_000,
    sessionKey: `agent:engram:${id}`,
    agentRunId: id,
    pendingBefore: 3,
    pendingAfter: 0,
    inboxItemsAdmitted: [],
    inboxItemsRemaining: [],
    inboxItemsCleared: [],
    organizeOnceItemsAdmitted: [],
    organizeOnceItemsCleared: [],
    cleanupPendingBefore: false,
    cleanupPendingAfter: false,
    cleanupCompleted: null,
    summary: null,
    error: null,
    failureScope: null,
    failurePermanence: null,
    failureCategory: null,
    failureCode: null,
  };
}

function headerOf(name: string) {
  const heading = screen.getByRole("heading", { level: 2, name });
  return { heading, header: heading.closest("header") as HTMLElement };
}

function countOf(header: HTMLElement) {
  return header.querySelector("[data-section-count]");
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listQueue.mockResolvedValue({ items: [queued], total: 1, hasMore: false, limit: 100, offset: 0 });
  mocks.listRuns.mockResolvedValue({
    items: [run("a"), run("b"), run("c")],
    total: 3,
    hasMore: false,
    limit: 40,
    offset: 0,
    daily: [],
  });
});

describe("EngramSection's header", () => {
  it("is the shared section header: a full-size h2, the count of a list and one line, on no band", () => {
    const { container } = render(
      <EngramSection title="Things" description="What the things are." count="4 things" action={<button type="button">Go</button>}>
        <p>content</p>
      </EngramSection>,
    );

    const section = screen.getByRole("region", { name: "Things" });
    const { heading, header } = headerOf("Things");
    expect(header).toHaveAttribute("data-testid", "engram-section-header");
    expect(heading.className).toMatch(/\btext-xl\b/);
    expect(heading.className).not.toMatch(/\btext-sm\b/);
    expect(countOf(header)).toHaveTextContent("4 things");
    expect(header).toHaveTextContent("What the things are.");
    expect(within(header).getByRole("button", { name: "Go" })).toBeInTheDocument();
    // No band: neither the section nor its header draws a rule or a surface.
    expect(container.innerHTML).not.toMatch(/border-b|bg-card|shadow-surface/);
    expect(within(section).getByText("content")).toBeInTheDocument();
  });

  it("leaves the count out when the section is not a list", () => {
    render(
      <EngramSection title="A form" description="Not a list.">
        <p>content</p>
      </EngramSection>,
    );

    expect(countOf(headerOf("A form").header)).toBeNull();
  });
});

describe("the Engram pages' section headers", () => {
  it("Overview: Current work and Memory Spaces count their lists, each with its one line", async () => {
    render(
      <MemoryRouter>
        <EngramOverview snapshot={snapshot} refresh={vi.fn()} />
      </MemoryRouter>,
    );

    const memory = headerOf("Memory Spaces");
    expect(countOf(memory.header)).toHaveTextContent("2 Memory Spaces");
    expect(memory.header).toHaveTextContent("Each Memory Space Engram looks after, and when it sleeps.");
    // The count moved out of the sentence into the header.
    expect(memory.header).not.toHaveTextContent(/registered space/);

    const work = headerOf("Current work");
    expect(work.header).toHaveTextContent("Sleep runs in progress and waiting to start.");
    // The queue's count arrives with the queue, never as a guess before it.
    expect(countOf(work.header)).toBeNull();
    await waitFor(() => expect(countOf(headerOf("Current work").header)).toHaveTextContent("1 run"));
  });

  it("History: Sleep runs counts the runs once they have loaded", async () => {
    render(
      <MemoryRouter>
        <EngramHistory snapshot={snapshot} />
      </MemoryRouter>,
    );

    expect(countOf(headerOf("Sleep runs").header)).toBeNull();
    await waitFor(() => expect(countOf(headerOf("Sleep runs").header)).toHaveTextContent("3 runs"));
    expect(headerOf("Sleep runs").header).toHaveTextContent("Every run Engram has finished and how it ended.");
    // The filter follows the header (ui-design: header, then filter, then the list); Refresh is the page header's.
    const filter = screen.getByRole("combobox", { name: "Memory Space" });
    expect(headerOf("Sleep runs").header.contains(filter)).toBe(false);
    expect(within(headerOf("Sleep runs").header).queryByRole("button")).toBeNull();
  });

  it("Settings: every section has a real heading and one line, and only the Memory Space list counts", () => {
    render(
      <MemoryRouter>
        <EngramSettings snapshot={snapshot} refresh={vi.fn()} />
      </MemoryRouter>,
    );

    const names = ["Scheduling", "Safety circuit", "Memory Space schedules"];
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(names);
    for (const name of names) {
      const { heading, header } = headerOf(name);
      expect(heading.className).toMatch(/\btext-xl\b/);
      expect(header.querySelector("p:not([data-section-count])")?.textContent?.length).toBeGreaterThan(10);
      expect(screen.getByRole("region", { name })).toBeInTheDocument();
    }
    for (const name of names.slice(0, 2)) expect(countOf(headerOf(name).header)).toBeNull();
    expect(countOf(headerOf("Memory Space schedules").header)).toHaveTextContent("2 Memory Spaces");

    // A search shows how many it leaves.
    fireEvent.change(screen.getByLabelText("Search Memory Spaces"), { target: { value: "travel" } });
    expect(countOf(headerOf("Memory Space schedules").header)).toHaveTextContent("1 of 2 Memory Spaces");
  });
});
