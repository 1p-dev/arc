/**
 * The Engram page's gallery (Admin › Memory › Engram, `/admin/engram` with its Overview, History and Settings tabs):
 * the real page over a fake gateway that answers `engram.coordinator.status`, `engram.queue.list` and
 * `engram.runs.list` and records every write (`engram.trigger`, `engram.queue.cancel`, the settings updates and the
 * three recovery actions). The example instance is mai's shape: eight Memory Spaces, one sleeping, two waiting, one
 * paused on its own after two failures in a row, one switched off after a permanent fault, and a run history of
 * every result.
 *
 * `?tab=overview|history|settings`, `&state=full|empty|error|loading|unavailable|locked|lowcap`,
 * `&queue=error|loading`, `&runs=error|loading|empty`, `&space=<slug>` (History's filter), `&theme=dark`.
 * `window.__writes` lists the writes, for the shooter. Served by `vite` from `ui/` at
 * `/dev-cards/gallery-engram-page.html`; `gallery-engram-page.shoot.mjs` shoots it on a runner. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "../src/index.css";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import type {
  EngramCoordinatorSnapshot,
  EngramMemorySpaceSnapshot,
  EngramQueueItem,
  EngramRun,
  EngramRunDailySummary,
  EngramRunStatus,
} from "../src/gateway/engramCoordinatorApi";
import { GatewayContext } from "../src/gateway/store";
import EngramCoordinator from "../src/pages/EngramCoordinator";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const tab = params.get("tab") ?? "overview";
const state = params.get("state") ?? "full";
const queueState = params.get("queue");
const runsState = params.get("runs");
const space = params.get("space");
document.documentElement.classList.toggle("dark", theme === "dark");

const NOW = Date.now();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const iso = (at: number) => new Date(at).toISOString();

function memorySpace(slug: string, title: string | null, patch: Partial<EngramMemorySpaceSnapshot> = {}): EngramMemorySpaceSnapshot {
  return {
    slug,
    title,
    sleepEnabled: true,
    thresholdFiles: 15,
    thresholdMinutes: 2_880,
    discoveredAt: iso(NOW - 60 * DAY),
    lastSleepAt: iso(NOW - 6 * HOUR),
    lastStartedAt: iso(NOW - 6 * HOUR - 4 * MINUTE),
    faultAt: null,
    faultReason: null,
    faultScope: null,
    faultPermanence: null,
    faultCategory: null,
    faultCode: null,
    cooldownUntil: null,
    parkSignature: null,
    parkedAt: null,
    consecutiveParks: 0,
    successfulRunsSinceCleanup: 3,
    lastCleanupAttemptAt: null,
    lastCleanupCompletedAt: null,
    queueStatus: null,
    ...patch,
  };
}

const SPACES: EngramMemorySpaceSnapshot[] = [
  memorySpace("business-brain", "Business Brain", { queueStatus: "running", lastSleepAt: iso(NOW - 4 * HOUR), lastStartedAt: iso(NOW - 6 * MINUTE) }),
  memorySpace("engram", "Mai Memory", { queueStatus: "queued", lastSleepAt: iso(NOW - 20 * HOUR) }),
  memorySpace("ombd-test-lisbon", "OMBD test Lisbon", { queueStatus: "queued", thresholdFiles: 5, thresholdMinutes: 720 }),
  memorySpace("ombd-test-paris", "OMBD test Paris", {
    lastSleepAt: iso(NOW - 3 * DAY),
    lastStartedAt: iso(NOW - 4 * HOUR),
    faultAt: iso(NOW - 4 * HOUR),
    faultReason: "Engram session ended without verified completion",
    faultScope: "memory_space",
    faultPermanence: "transient",
    faultCategory: "completion",
    faultCode: "unverified_completion",
    cooldownUntil: NOW + 20 * HOUR,
    parkSignature: "completion/unverified_completion",
    parkedAt: NOW - 4 * HOUR,
    consecutiveParks: 2,
  }),
  memorySpace("legal-memory", "Legal memory", {
    sleepEnabled: false,
    lastSleepAt: iso(NOW - 9 * DAY),
    lastStartedAt: iso(NOW - 2 * DAY),
    faultAt: iso(NOW - 2 * DAY),
    faultReason: "The Memory Space has no README.md, so Engram cannot tell what belongs in it.",
    faultScope: "memory_space",
    faultPermanence: "permanent",
    faultCategory: "contract",
    faultCode: "memory_contract_invalid",
  }),
  memorySpace("coordinator-memory", "Coordinator memory", { thresholdMinutes: 1_440 }),
  memorySpace("player-one-support-kb", "Player One Support Knowledge Base", { thresholdFiles: 40, thresholdMinutes: 10_080, lastSleepAt: iso(NOW - 2 * DAY) }),
  memorySpace("dina-redline-memory", null, { lastSleepAt: iso(NOW - 44 * DAY), lastStartedAt: iso(NOW - 44 * DAY) }),
];

function queueItem(id: string, slug: string, patch: Partial<EngramQueueItem>): EngramQueueItem {
  return {
    id,
    slug,
    triggerKind: "automatic",
    reason: "files",
    priority: 1,
    status: "queued",
    queuedAt: NOW - 3 * MINUTE,
    notBeforeAt: NOW + 2 * MINUTE,
    startedAt: null,
    sessionKey: null,
    agentRunId: null,
    pendingSnapshot: ["inbox/a.md", "inbox/b.md"],
    lastError: null,
    attempts: 0,
    leaseOwner: null,
    leaseExpiresAt: null,
    lastCheckpointAt: null,
    nextHealthCheckAt: null,
    healthCheckDeadline: null,
    updatedAt: NOW,
    ...patch,
  };
}

const QUEUE: EngramQueueItem[] = [
  queueItem("q-1", "business-brain", {
    status: "running",
    startedAt: NOW - 6 * MINUTE,
    sessionKey: "agent:engram:sleep-business-brain",
    nextHealthCheckAt: NOW + 4 * MINUTE,
    pendingSnapshot: Array.from({ length: 18 }, (_, n) => `inbox/note-${n}.md`),
  }),
  queueItem("q-2", "engram", { reason: "minutes", pendingSnapshot: ["inbox/standup.md"] }),
  queueItem("q-3", "ombd-test-lisbon", { triggerKind: "manual", reason: "manual", priority: 5, notBeforeAt: NOW + 40 * MINUTE, pendingSnapshot: [] }),
];

const RUN_SLUGS = ["business-brain", "engram", "ombd-test-paris", "legal-memory", "coordinator-memory", "ombd-test-lisbon"];
const RUN_STATUSES: EngramRunStatus[] = ["completed", "completed", "partial", "completed", "failed", "completed", "timed_out", "completed", "faulted", "cancelled", "completed"];

function run(n: number): EngramRun {
  const slug = RUN_SLUGS[n % RUN_SLUGS.length];
  const status = n === 0 ? "running" : RUN_STATUSES[n % RUN_STATUSES.length];
  const startedAt = NOW - n * 5 * HOUR - 6 * MINUTE;
  const durationMs = status === "running" ? null : (90 + ((n * 37) % 600)) * 1_000;
  const failed = status === "failed" || status === "timed_out" || status === "faulted";
  const before = 4 + ((n * 7) % 20);
  return {
    id: `run-${n}`,
    queueId: null,
    slug,
    triggerKind: n % 5 === 3 ? "manual" : "automatic",
    reason: n % 5 === 3 ? "manual" : n % 2 === 0 ? "files" : "minutes",
    status,
    queuedAt: startedAt - MINUTE,
    startedAt,
    finishedAt: durationMs === null ? null : startedAt + durationMs,
    durationMs,
    sessionKey: `agent:engram:sleep-${n}`,
    agentRunId: `agent-run-${n}`,
    pendingBefore: before,
    pendingAfter: status === "running" ? null : status === "completed" ? 0 : Math.max(1, before - 3),
    inboxItemsAdmitted: Array.from({ length: Math.min(before, 4) }, (_, i) => `memory/inbox/2026-11-${10 + i}-${slug}-note.md`),
    inboxItemsCleared: status === "running" ? null : Array.from({ length: status === "completed" ? Math.min(before, 4) : 1 }, (_, i) => `memory/inbox/2026-11-${10 + i}-${slug}-note.md`),
    inboxItemsRemaining: status === "running" ? null : status === "completed" ? [] : [`memory/inbox/2026-11-13-${slug}-note.md`],
    organizeOnceItemsAdmitted: n % 4 === 0 ? ["memory/people/frank.md"] : [],
    organizeOnceItemsCleared: n % 4 === 0 ? ["memory/people/frank.md"] : [],
    cleanupPendingBefore: n % 6 === 0,
    cleanupPendingAfter: status === "running" ? null : false,
    cleanupCompleted: n % 6 === 0 ? status === "completed" : null,
    summary: null,
    error: failed
      ? status === "faulted"
        ? "The Memory Space has no README.md, so Engram cannot tell what belongs in it."
        : status === "timed_out"
          ? "No health reply within 5 minutes of the check."
          : "Engram session ended without verified completion"
      : null,
    failureScope: failed ? (status === "faulted" ? "memory_space" : "system") : null,
    failurePermanence: failed ? (status === "faulted" ? "permanent" : "unknown") : null,
    failureCategory: failed ? (status === "faulted" ? "contract" : "completion") : null,
    failureCode: failed ? (status === "faulted" ? "memory_contract_invalid" : "unverified_completion") : null,
  };
}

const RUNS: EngramRun[] = Array.from({ length: 46 }, (_, n) => run(n));

function daily(slug: string): EngramRunDailySummary[] {
  return Array.from({ length: 5 }, (_, d) => {
    const date = new Date(NOW - d * DAY).toISOString().slice(0, 10);
    return {
      date,
      runs: 1 + (d % 3),
      inboxItemsAdmitted: 6 + d,
      inboxItemsCleared: d === 1 ? 2 : 6 + d,
      totalDurationMs: (3 + d) * 60_000,
      averageDurationMs: (90 + d * 20) * 1_000,
      maxDurationMs: (180 + d * 40) * 1_000,
      terminalStatusCounts: {
        completed: 1 + (d % 2),
        partial: d === 1 ? 1 : 0,
        faulted: slug === "legal-memory" && d === 2 ? 1 : 0,
        failed: d === 3 ? 1 : 0,
        timed_out: 0,
        cancelled: 0,
      },
      latestFinishedAt: NOW - d * DAY,
    };
  });
}

function snapshot(): EngramCoordinatorSnapshot {
  const empty = state === "empty";
  const locked = state === "locked";
  const lowcap = state === "lowcap";
  const items = empty ? [] : SPACES;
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
    cooldownUntil: locked ? NOW + 20 * HOUR : null,
    consecutiveFailures: locked ? 7 : empty ? 0 : 1,
    lastFailureAt: empty ? null : NOW - 4 * HOUR,
    lastFailureReason: empty ? null : "Engram session ended without verified completion",
    circuitDisabledAt: locked ? NOW - 4 * HOUR : null,
    circuitDisabledReason: locked ? "Seven consecutive Engram runs failed without a verified completion." : null,
    probationAfterAt: null,
    updatedAt: "2026-11-15T09:00:00.000Z",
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
    pause: locked
      ? { paused: true, code: "circuit_disabled", reason: "Engram is safety-locked." }
      : lowcap
        ? { paused: true, code: "low_capacity", reason: "Every metered account for Engram's model is inside its 10% reserve." }
        : { paused: false, code: null, reason: null },
    activeCount: empty || locked ? 0 : 1,
    queuedCount: empty || locked ? 0 : 2,
    lastScanAt: NOW - 25_000,
    nextScanAt: NOW + 35_000,
    memorySpaces: { items, total: items.length, hasMore: false, limit: 200, offset: 0 },
  };
}

const writes: Array<{ method: string; params: Record<string, unknown> }> = [];
(window as unknown as { __writes: typeof writes }).__writes = writes;

const ok = (payload: unknown) => ({ ok: true, payload });
const fail = (message: string) => ({ ok: false, error: { code: "UNAVAILABLE", message } });
const never = new Promise<never>(() => {});

const WRITE_METHODS = new Set([
  "engram.trigger",
  "engram.queue.cancel",
  "engram.coordinator.settings.update",
  "engram.memory.settings.update",
  "engram.coordinator.cooldown.clear",
  "engram.memory.cooldown.clear",
  "engram.coordinator.reenable",
]);

const gateway = {
  status: "connected",
  error: null,
  features: {
    methods: state === "unavailable" ? [] : ["engram.coordinator.status", "engram.queue.list", "engram.runs.list"],
    events: [],
  },
  on: () => () => {},
  onStatus: () => () => {},
  request: async (method: string, p: Record<string, unknown> = {}) => {
    if (method === "engram.coordinator.status") {
      if (state === "loading") return never;
      if (state === "error") return fail("The gateway did not answer in time.");
      return ok(snapshot());
    }
    if (method === "engram.queue.list") {
      if (queueState === "loading") return never;
      if (queueState === "error") return fail("The queue could not be read.");
      const items = state === "empty" || state === "locked" ? [] : QUEUE;
      return ok({ items, total: items.length, hasMore: false, limit: 200, offset: 0 });
    }
    if (method === "engram.runs.list") {
      if (runsState === "loading") return never;
      if (runsState === "error") return fail("The run history could not be read.");
      const slug = typeof p.slug === "string" ? p.slug : null;
      const all = state === "empty" || runsState === "empty" ? [] : RUNS.filter((r) => slug === null || r.slug === slug);
      const offset = Number(p.offset ?? 0);
      const limit = Number(p.limit ?? 40);
      const items = all.slice(offset, offset + limit);
      return ok({
        items,
        total: all.length,
        hasMore: offset + items.length < all.length,
        limit,
        offset,
        daily: slug && all.length > 0 ? daily(slug) : [],
      });
    }
    if (WRITE_METHODS.has(method)) {
      writes.push({ method, params: p });
      return ok({});
    }
    return ok({});
  },
};

const path = tab === "overview" ? "/admin/engram" : `/admin/engram/${tab}`;
const entry = space ? `${path}?space=${encodeURIComponent(space)}` : path;

function Gallery() {
  useEffect(() => {
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    // The page draws once the status, the queue and the runs have answered; a load shows its skeleton after 300 ms.
    const slow = state === "loading" || queueState === "loading" || runsState === "loading";
    const id = window.setTimeout(() => void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready))), slow ? 1200 : 700);
    return () => window.clearTimeout(id);
  }, []);
  return (
    <GatewayContext.Provider value={gateway as never}>
      <SiteAssistProvider>
        <TooltipProvider>
          <HeaderSearchProvider>
            <MemoryRouter initialEntries={[entry]}>
              <div data-gallery-state={state} className="h-[100dvh] bg-background text-foreground">
                <EngramCoordinator />
              </div>
            </MemoryRouter>
          </HeaderSearchProvider>
        </TooltipProvider>
      </SiteAssistProvider>
    </GatewayContext.Provider>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
