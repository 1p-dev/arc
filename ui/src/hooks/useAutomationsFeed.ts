// The automations feed engine, read by the dashboard (status row and work
// list). It served the Active page, retired on 2026-10-13, whose tabs it
// still takes.
//
// Aggregates the three job sources (flows / jobs / scheduled-cron) for the
// active tab into one `active-order` list, paged independently per source with
// infinite scroll (~20 per source per page). Active items are guaranteed on
// page 0 of every source (the jobs/flows endpoints return active-order, the
// active tab filters to live statuses), so the merged list always leads with
// live work. Live refresh piggybacks on the orchestration event stream (the
// same one useFlowRuns / useJobList use) and runtime reconnects.

import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ContextType } from "react";
import { GatewayContext } from "@/gateway/store";
import { getOrchestrationEventStream, type OrchestrationEvent } from "@/gateway/orchestrationEvents";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import type { JobSummary, JobView } from "@/gateway/jobsApi";
import type { FlowRun, FlowRunStatus } from "@flowdown/types.js";
import type { CronJob, CronRunLogEntry, CronRunStatus } from "@/components/cron/cron-utils";
import {
  type AutomationCard,
  compareActiveOrder,
  fromCronRunLog,
  fromCronRunningJob,
  fromFlowRun,
  fromJob,
} from "@/lib/automations";

export type AutomationTab = "overview" | "active" | "completed" | "failed";

const PAGE = 20;
const LIVE_FLOW_STATUSES: FlowRunStatus[] = ["running", "suspended", "awaiting_child"];

// Orchestration event types that change what the hub shows (jobs, their tasks/
// runs, and flow runs). Other stream events (chat, skills, workspace, agents,
// memory) are ignored so the feed doesn't refetch on unrelated noise. Cron is
// NOT on this stream -- the 12s poll covers it.
const REFRESH_EVENTS: ReadonlySet<OrchestrationEvent["type"]> = new Set([
  "job.updated", "job.deleted", "tasks.updated", "runs.updated",
  "flow.run.updated", "flow.run.cancelled",
]);

interface SourceState {
  cards: AutomationCard[];
  /** Offset for the NEXT page. */
  offset: number;
  hasMore: boolean;
}
const EMPTY_SOURCE: SourceState = { cards: [], offset: 0, hasMore: false };

function preserveAllProjectsScope(card: AutomationCard, allProjects: boolean): AutomationCard {
  // Job and flow cards land on standalone entity pages that load directly by
  // id. Scheduled cards land back on CronJobs, whose run history follows the
  // page's project scope, so an all-projects feed must carry that scope along.
  if (!allProjects || card.kind !== "cron") return card;
  return { ...card, href: `${card.href}?scope=all` };
}

// Per-tab JOB views. These are the UNION of server views whose rows match the
// client bucket the cards land in, so a tab shows exactly what Overview buckets
// the same way (no card that glows "active" on Overview goes missing on Active):
//   - active   = working + needs_input (view "active") PLUS paused + recovering
//                (view "paused"; recovering is needsResume -> not running -> paused)
//   - failed   = completed-with-failures (view "failed") PLUS cancelled
//   - completed/overview unchanged
function jobsViewsFor(tab: AutomationTab): JobView[] {
  switch (tab) {
    case "overview": return ["all"];
    case "active": return ["active", "paused"];
    case "completed": return ["completed"];
    case "failed": return ["failed", "cancelled"];
  }
}
function flowParamsFor(tab: AutomationTab): { status?: FlowRunStatus[]; order?: "active-order" } {
  switch (tab) {
    case "overview": return { order: "active-order" };
    case "active": return { status: LIVE_FLOW_STATUSES, order: "active-order" };
    case "completed": return { status: ["completed", "stopped"] };
    case "failed": return { status: ["failed", "cancelled"] };
  }
}
/** Recent terminal cron runs to include, and the status filter (none = all). */
function cronRunsFor(tab: AutomationTab): { include: boolean; status?: CronRunStatus } {
  switch (tab) {
    case "overview": return { include: true };
    case "active": return { include: false };
    case "completed": return { include: true, status: "ok" };
    case "failed": return { include: true, status: "error" };
  }
}
const showsRunningCron = (tab: AutomationTab) => tab === "overview" || tab === "active";

type Gw = ContextType<typeof GatewayContext>;

async function fetchJobs(gw: Gw, views: JobView[], offset: number, projectId?: string): Promise<SourceState & { ok: boolean }> {
  // Fetch each view at the same offset and merge -- one logical "jobs" page.
  const results = await Promise.all(views.map(async (view) => {
    const res = await gw.request("job.list", {
      view,
      offset,
      limit: PAGE,
      ...(projectId ? { projectId } : {}),
    });
    if (!res.ok || !res.payload) return { ok: false, rows: [] as JobSummary[], total: 0 };
    const p = res.payload as { jobs?: JobSummary[]; total?: number };
    const rows = p.jobs ?? [];
    return { ok: true, rows, total: p.total ?? rows.length };
  }));
  const ok = results.some((r) => r.ok);
  const cards = results.flatMap((r) => r.rows).map(fromJob).filter((c): c is AutomationCard => c != null);
  const hasMore = results.some((r) => offset + r.rows.length < r.total);
  return { ok, cards, offset: offset + PAGE, hasMore };
}

async function fetchFlows(gw: Gw, tab: AutomationTab, offset: number, projectId?: string): Promise<SourceState & { ok: boolean }> {
  const { status, order } = flowParamsFor(tab);
  const res = await gw.request("flow.runs.list", {
    ...(status ? { status } : {}),
    ...(order ? { order } : {}),
    offset,
    limit: PAGE,
    ...(projectId ? { projectId } : {}),
  });
  if (!res.ok || !res.payload) return { ok: false, ...EMPTY_SOURCE, offset };
  const p = res.payload as { runs?: FlowRun[]; total?: number };
  const rows = p.runs ?? [];
  const cards = rows.map(fromFlowRun);
  return { ok: true, cards, offset: offset + rows.length, hasMore: offset + rows.length < (p.total ?? rows.length) };
}

async function fetchCronRuns(gw: Gw, tab: AutomationTab, offset: number, projectId?: string): Promise<SourceState & { ok: boolean }> {
  const cfg = cronRunsFor(tab);
  if (!cfg.include) return { ok: true, ...EMPTY_SOURCE };
  const res = await gw.request("cron.runs", {
    scope: "all",
    sortDir: "desc",
    offset,
    limit: PAGE,
    ...(cfg.status ? { status: cfg.status } : {}),
    ...(projectId ? { projectId } : {}),
  });
  if (!res.ok || !res.payload) return { ok: false, ...EMPTY_SOURCE, offset };
  const p = res.payload as { entries?: CronRunLogEntry[]; total?: number; hasMore?: boolean };
  const rows = p.entries ?? [];
  return {
    ok: true,
    cards: rows.map(fromCronRunLog),
    offset: offset + rows.length,
    hasMore: p.hasMore ?? offset + rows.length < (p.total ?? rows.length),
  };
}

/** Currently-running cron jobs (pinned, not paged) + count of armed (enabled) jobs. */
async function fetchRunningCron(gw: Gw, projectId?: string): Promise<{ ok: boolean; running: AutomationCard[]; armed: number }> {
  const res = await gw.request("cron.list", {
    includeDisabled: true,
    limit: 200,
    ...(projectId ? { projectId } : {}),
  });
  if (!res.ok || !res.payload) return { ok: false, running: [], armed: 0 };
  const payload = res.payload as { jobs?: CronJob[] } | CronJob[];
  const jobs = Array.isArray(payload) ? payload : payload.jobs ?? [];
  const running = jobs.filter((j) => j.state?.runningAtMs).map(fromCronRunningJob);
  const armed = jobs.filter((j) => j.enabled !== false && !j.state?.runningAtMs).length;
  return { ok: true, running, armed };
}

export interface AutomationsFeed {
  cards: AutomationCard[];
  loading: boolean;
  hasMore: boolean;
  /** True only while a further page is being fetched (the infinite-scroll spinner). */
  loadingMore: boolean;
  loadMore: () => void;
  /** Enabled cron jobs that are armed but not currently running (empty-state footnote). */
  armedCronCount: number;
}

export interface AutomationsFeedScope {
  /** False while the owning surface's project scope is unresolved. */
  ready: boolean;
  /** RPC scope. Undefined is deliberately instance-wide once ready. */
  projectId: string | undefined;
  /** Preserve the legacy all-projects seed on scheduled-task deep links. */
  allProjects: boolean;
}

export function useAutomationsFeed(tab: AutomationTab, scope: AutomationsFeedScope): AutomationsFeed {
  const gw = useContext(GatewayContext);
  const { ready, projectId, allProjects } = scope;
  const scopeKey = `${tab}\u0000${ready ? (projectId ?? "") : "__pending__"}`;
  const [jobs, setJobs] = useState<SourceState>(EMPTY_SOURCE);
  const [flows, setFlows] = useState<SourceState>(EMPTY_SOURCE);
  const [cronRuns, setCronRuns] = useState<SourceState>(EMPTY_SOURCE);
  const [pinned, setPinned] = useState<AutomationCard[]>([]);
  const [armedCronCount, setArmedCronCount] = useState(0);
  const [loadedScopeKey, setLoadedScopeKey] = useState<string | null>(null);
  const loadedScopeKeyRef = useRef<string | null>(null);
  const reqId = useRef(0);
  const loadingMore = useRef(false);
  // The ref guards re-entry; the state drives the spinner, which shows only
  // while a page is in flight rather than whenever more pages exist.
  const [loadingMorePage, setLoadingMorePage] = useState(false);
  // True once the operator has paged past the first page. While paged, we don't
  // auto-collapse the list back to page 0 on every live event (that would yank a
  // scrolled-down reader to the top); live refresh resumes on tab switch.
  const pagedRef = useRef(false);

  // Initial / reset load: page 0 of every enabled source + pinned running cron.
  const reset = useCallback(async () => {
    const id = ++reqId.current;
    pagedRef.current = false;
    if (!ready || gw.status !== "connected") return;
    const [j, f, c, running] = await Promise.all([
      fetchJobs(gw, jobsViewsFor(tab), 0, projectId),
      fetchFlows(gw, tab, 0, projectId),
      fetchCronRuns(gw, tab, 0, projectId),
      showsRunningCron(tab) ? fetchRunningCron(gw, projectId) : Promise.resolve({ ok: true, running: [], armed: 0 }),
    ]);
    if (reqId.current !== id) return; // a newer load superseded us
    const sameScope = loadedScopeKeyRef.current === scopeKey;
    if (!sameScope || j.ok) setJobs({ cards: j.cards, offset: j.offset, hasMore: j.hasMore });
    if (!sameScope || f.ok) setFlows({ cards: f.cards, offset: f.offset, hasMore: f.hasMore });
    if (!sameScope || c.ok) setCronRuns({ cards: c.cards, offset: c.offset, hasMore: c.hasMore });
    if (!sameScope || running.ok) {
      setPinned(running.running);
      setArmedCronCount(running.armed);
    }
    loadedScopeKeyRef.current = scopeKey;
    setLoadedScopeKey(scopeKey);
  }, [gw, projectId, ready, scopeKey, tab]);

  const loadMore = useCallback(async () => {
    if (!ready || loadingMore.current) return;
    if (gw.status !== "connected") return;
    if (!jobs.hasMore && !flows.hasMore && !cronRuns.hasMore) return;
    loadingMore.current = true;
    setLoadingMorePage(true);
    const id = reqId.current;
    let pages: [SourceState | null, SourceState | null, SourceState | null];
    try {
      pages = await Promise.all([
        jobs.hasMore ? fetchJobs(gw, jobsViewsFor(tab), jobs.offset, projectId) : Promise.resolve(null),
        flows.hasMore ? fetchFlows(gw, tab, flows.offset, projectId) : Promise.resolve(null),
        cronRuns.hasMore ? fetchCronRuns(gw, tab, cronRuns.offset, projectId) : Promise.resolve(null),
      ]);
    } catch {
      // A failed page keeps hasMore as it was, so the next scroll retries it.
      // It used to leave the re-entry guard set, so no page ever loaded again.
      return;
    } finally {
      loadingMore.current = false;
      setLoadingMorePage(false);
    }
    const [j, f, c] = pages;
    if (reqId.current !== id) return; // a reset happened mid-flight; drop this page
    pagedRef.current = true;
    if (j) setJobs((prev) => ({ cards: [...prev.cards, ...j.cards], offset: j.offset, hasMore: j.hasMore }));
    if (f) setFlows((prev) => ({ cards: [...prev.cards, ...f.cards], offset: f.offset, hasMore: f.hasMore }));
    if (c) setCronRuns((prev) => ({ cards: [...prev.cards, ...c.cards], offset: c.offset, hasMore: c.hasMore }));
  }, [cronRuns, flows, gw, jobs, projectId, ready, tab]);

  // Load on tab change / mount.
  useEffect(() => { void reset(); }, [reset]);

  // Reload page 0 on reconnect and whenever the orchestration stream reports a
  // flow/job/run/cron change. The stream polls server-side, so this stays live
  // without our own timer. Debounced to coalesce bursts; skipped while the
  // operator has paged down (so live churn never yanks them back to the top).
  useEffect(() => {
    if (!ready || gw.status !== "connected") return;
    const stream = getOrchestrationEventStream(gw);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = (ev: OrchestrationEvent) => {
      if (!REFRESH_EVENTS.has(ev.type)) return;
      if (pagedRef.current) return;
      clearTimeout(timer);
      timer = setTimeout(() => { void reset(); }, 800);
    };
    const unsub = stream.subscribe(schedule);
    const offStatus = gw.onStatus((s) => { if (s === "connected") void reset(); });
    return () => { clearTimeout(timer); unsub(); offStatus(); };
  }, [gw, ready, reset]);

  // The orchestration stream carries job + flow events, but NOT cron: a cron
  // run starting/finishing won't emit there. A light poll keeps scheduled
  // tasks live (and backstops jobs/flows) while the tab is visible. Paused
  // while the operator has paged down so it never yanks them back to the top.
  useVisiblePolling(() => {
    if (gw.status === "connected" && !pagedRef.current) void reset();
  }, ready, 12_000);

  const cards = useMemo(() => {
    const seen = new Set<string>();
    const merged: AutomationCard[] = [];
    for (const sourceCard of [...pinned, ...jobs.cards, ...flows.cards, ...cronRuns.cards]) {
      if (seen.has(sourceCard.id)) continue;
      seen.add(sourceCard.id);
      merged.push(preserveAllProjectsScope(sourceCard, allProjects));
    }
    return merged.sort(compareActiveOrder);
  }, [allProjects, pinned, jobs.cards, flows.cards, cronRuns.cards]);

  // Stable public loadMore: loadMore's identity changes every render (its deps
  // include the source state), which would otherwise tear down + rebuild the
  // page's IntersectionObserver each render. A ref + stable wrapper keeps the
  // returned handle constant.
  const loadMoreRef = useRef(loadMore);
  loadMoreRef.current = loadMore;
  const stableLoadMore = useCallback(() => void loadMoreRef.current(), []);

  const scopeReady = ready && loadedScopeKey === scopeKey;
  return {
    cards: scopeReady ? cards : [],
    loading: !scopeReady,
    hasMore: scopeReady && (jobs.hasMore || flows.hasMore || cronRuns.hasMore),
    loadingMore: scopeReady && loadingMorePage,
    loadMore: stableLoadMore,
    armedCronCount: scopeReady ? armedCronCount : 0,
  };
}
