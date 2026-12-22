// The dashboard's "Last 24 hours": jobs, flows and scheduled runs that
// finished in the window, folded into one list by components/dashboard/run-rows.
//
// Bounded reads: one page per source, newest first, cut at the window. Jobs
// and flows refresh from the orchestration event stream; scheduled runs are
// not on that stream, so the caller passes a `refreshKey` that changes when
// the set of running work changes, and a slow poll backs both up.

import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { GatewayContext } from "@/gateway/store";
import { getOrchestrationEventStream, type OrchestrationEvent } from "@/gateway/orchestrationEvents";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import type { JobSummary, JobView } from "@/gateway/jobsApi";
import type { FlowRun, FlowRunStatus } from "@flowdown/types.js";
import type { CronRunLogEntry } from "@/components/cron/cron-utils";
import { type AutomationCard, fromCronRunLog, fromFlowRun, fromJob } from "@/lib/automations";
import { type FinishedRun, finishedRunsFromCards, HISTORY_WINDOW_MS } from "@/components/dashboard/run-rows";
import type { AutomationsFeedScope } from "@/hooks/useAutomationsFeed";

const JOB_VIEWS: JobView[] = ["completed", "failed", "cancelled"];
const FLOW_STATUSES: FlowRunStatus[] = ["completed", "stopped", "failed", "cancelled"];
const JOB_LIMIT = 20;
const FLOW_LIMIT = 50;
const CRON_LIMIT = 200;
const POLL_MS = 60_000;
const REFRESH_EVENTS: ReadonlySet<OrchestrationEvent["type"]> = new Set([
  "job.updated", "job.deleted", "flow.run.updated", "flow.run.cancelled",
]);

export interface RecentRuns {
  runs: FinishedRun[];
  loading: boolean;
  /** True when at least one source hit its page limit inside the 24-hour window. */
  capped: boolean;
  /** Total runs reported across sources when capped, or null if unknown. */
  totalAvailable: number | null;
}

export function useRecentRuns(scope: AutomationsFeedScope & { refreshKey?: string }): RecentRuns {
  const gw = useContext(GatewayContext);
  const { ready, projectId, allProjects, refreshKey } = scope;
  const scopeKey = ready ? (projectId ?? "") : "__pending__";
  const [runs, setRuns] = useState<FinishedRun[]>([]);
  const [capped, setCapped] = useState(false);
  const [totalAvailable, setTotalAvailable] = useState<number | null>(null);
  const [loadedScopeKey, setLoadedScopeKey] = useState<string | null>(null);
  const loadedScopeKeyRef = useRef<string | null>(null);
  const reqId = useRef(0);

  const load = useCallback(async () => {
    if (!ready || gw.status !== "connected") return;
    const id = ++reqId.current;
    const scoped = projectId ? { projectId } : {};
    const [jobPages, flowPage, cronPage] = await Promise.all([
      Promise.all(JOB_VIEWS.map((view) => gw.request("job.list", { view, offset: 0, limit: JOB_LIMIT, ...scoped }))),
      gw.request("flow.runs.list", { status: FLOW_STATUSES, offset: 0, limit: FLOW_LIMIT, ...scoped }),
      gw.request("cron.runs", { scope: "all", sortDir: "desc", offset: 0, limit: CRON_LIMIT, ...scoped }),
    ]);
    if (reqId.current !== id) return;
    const anyOk = jobPages.some((p) => p.ok) || flowPage.ok || cronPage.ok;
    if (!anyOk && loadedScopeKeyRef.current === scopeKey) {
      return;
    }

    const nowMs = Date.now();
    const sinceMs = nowMs - HISTORY_WINDOW_MS;
    const cards: AutomationCard[] = [];
    let isCapped = false;
    let totalSum = 0;
    let totalKnown = true;

    for (const page of jobPages) {
      if (!page.ok) continue;
      const payload = page.payload as { jobs?: JobSummary[]; total?: number } | undefined;
      const jobs = payload?.jobs ?? [];
      const pageCards: AutomationCard[] = [];
      for (const job of jobs) {
        const card = fromJob(job);
        if (card) {
          cards.push(card);
          pageCards.push(card);
        }
      }
      const inWindow = pageCards.filter((card) => card.endedAtMs != null && card.endedAtMs >= sinceMs);
      const oldestMs = pageCards.reduce<number | null>(
        (min, card) => (card.endedAtMs != null && (min == null || card.endedAtMs < min) ? card.endedAtMs : min),
        null,
      );
      const hasMore = typeof payload?.total === "number" && jobs.length < payload.total;
      if (hasMore && oldestMs != null && oldestMs >= sinceMs) {
        isCapped = true;
        totalSum += payload.total;
      } else {
        totalSum += inWindow.length;
      }
    }
    if (flowPage.ok) {
      const payload = flowPage.payload as { runs?: FlowRun[]; total?: number } | undefined;
      const flowRuns = payload?.runs ?? [];
      const flowCards = flowRuns.map(fromFlowRun);
      cards.push(...flowCards);
      const inWindow = flowCards.filter((card) => card.endedAtMs != null && card.endedAtMs >= sinceMs);
      const oldestMs = flowCards.reduce<number | null>(
        (min, card) => (card.endedAtMs != null && (min == null || card.endedAtMs < min) ? card.endedAtMs : min),
        null,
      );
      const hasMore = typeof payload?.total === "number" && flowRuns.length < payload.total;
      if (hasMore && oldestMs != null && oldestMs >= sinceMs) {
        isCapped = true;
        totalSum += payload.total;
      } else {
        totalSum += inWindow.length;
      }
    }
    if (cronPage.ok) {
      const payload = cronPage.payload as { entries?: CronRunLogEntry[]; total?: number; hasMore?: boolean } | undefined;
      const entries = payload?.entries ?? [];
      const cronCards = entries.map(fromCronRunLog);
      cards.push(...cronCards);
      const inWindow = cronCards.filter((card) => card.endedAtMs != null && card.endedAtMs >= sinceMs);
      const oldestMs = entries.reduce<number | null>(
        (min, entry) => (min == null || entry.ts < min ? entry.ts : min),
        null,
      );
      const hasMore = payload?.hasMore === true || (typeof payload?.total === "number" && entries.length < payload.total);
      if (hasMore && oldestMs != null && oldestMs >= sinceMs) {
        isCapped = true;
        if (typeof payload?.total === "number" && Number.isFinite(payload.total)) {
          totalSum += payload.total;
        } else {
          totalKnown = false;
        }
      } else {
        totalSum += inWindow.length;
      }
    }
    const finished = finishedRunsFromCards(cards, nowMs, {
      // Scheduled pages follow the page's own project scope, so an
      // all-projects dashboard carries that scope along (as the feed does).
      cronHref: (sourceId) => `/cron/${encodeURIComponent(sourceId)}${allProjects ? "?scope=all" : ""}`,
    });
    const shownCount = finished.reduce((acc, run) => acc + (run.repeats ? run.repeats.length : 1), 0);
    setRuns(finished);
    setCapped(isCapped);
    setTotalAvailable(isCapped && totalKnown && totalSum > shownCount ? totalSum : null);
    loadedScopeKeyRef.current = scopeKey;
    setLoadedScopeKey(scopeKey);
  }, [allProjects, gw, projectId, ready, scopeKey]);

  useEffect(() => { void load(); }, [load, refreshKey]);

  useEffect(() => {
    if (!ready || gw.status !== "connected") return;
    const stream = getOrchestrationEventStream(gw);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsub = stream.subscribe((event) => {
      if (!REFRESH_EVENTS.has(event.type)) return;
      clearTimeout(timer);
      timer = setTimeout(() => { void load(); }, 1500);
    });
    const offStatus = gw.onStatus((status) => { if (status === "connected") void load(); });
    return () => { clearTimeout(timer); unsub(); offStatus(); };
  }, [gw, load, ready]);

  useVisiblePolling(() => {
    if (gw.status === "connected") void load();
  }, ready, POLL_MS);

  const current = loadedScopeKey === scopeKey;
  return {
    runs: current ? runs : [],
    loading: !current,
    capped: current && capped,
    totalAvailable: current ? totalAvailable : null,
  };
}
