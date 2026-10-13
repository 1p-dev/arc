// What the Flows pages need beside the flows themselves: accepted builds,
// recent runs (live first) and the questions runs are waiting on. One bounded
// read of each, refreshed when a flow run changes (debounced, so a busy flow
// does not refetch on every step) and on demand.

import { useCallback, useContext, useEffect, useRef, useState } from "react";
import type { FlowRun } from "@flowdown/types.js";
import { GatewayContext } from "@/gateway/store";
import { getOrchestrationEventStream } from "@/gateway/orchestrationEvents";
import { OPEN_ASK_STATUSES, type FlowBuildSummary, type FlowPendingAsk } from "./flow-model";

export interface FlowActivityParams {
  /** Narrows runs to the flows of one project; omitted for all projects. */
  projectId?: string;
  /** With `flowName`, narrows builds and runs to one flow. */
  workspaceId?: string;
  flowName?: string;
  runLimit?: number;
  /** False while project scope is unresolved: nothing is fetched. */
  enabled?: boolean;
}

interface Snapshot {
  key: string;
  builds: FlowBuildSummary[];
  /** The builds read has answered at least once. */
  buildsLoaded: boolean;
  /** It returned fewer rows than its limit, so a flow missing from it has none. */
  buildsComplete: boolean;
  runs: FlowRun[];
  runsTotal: number;
  asks: FlowPendingAsk[];
  loading: boolean;
  error: string | null;
}

const EVENT_DEBOUNCE_MS = 1_500;

function emptySnapshot(key: string): Snapshot {
  return { key, builds: [], buildsLoaded: false, buildsComplete: false, runs: [], runsTotal: 0, asks: [], loading: true, error: null };
}

function errorMessage(err: unknown): string | undefined {
  if (!err) return undefined;
  if (typeof err === "string") return err;
  if (typeof err === "object" && "message" in err) return String((err as { message: unknown }).message);
  return String(err);
}

export function useFlowActivity(params: FlowActivityParams = {}) {
  const gw = useContext(GatewayContext);
  const { projectId, workspaceId, flowName, runLimit = 300, enabled = true } = params;
  const key = [projectId, workspaceId, flowName, runLimit].map((value) => value ?? "").join("\u0000");
  const [snapshot, setSnapshot] = useState<Snapshot>(() => emptySnapshot(key));
  const fetchId = useRef(0);
  // A change of scope shows nothing from the previous one, even for a frame.
  const current = snapshot.key === key ? snapshot : emptySnapshot(key);

  const load = useCallback(async () => {
    if (!enabled || gw.status !== "connected") return;
    const id = ++fetchId.current;
    setSnapshot((previous) => (previous.key === key ? { ...previous, loading: true } : emptySnapshot(key)));
    const one = workspaceId && flowName ? { workspaceId, flowName } : {};
    const buildLimit = one.flowName ? 50 : 500;
    try {
      const [buildsRes, runsRes, ...askResults] = await Promise.allSettled([
        gw.request("flow.builds.list", { ...one, status: "built", limit: buildLimit }),
        gw.request("flow.runs.list", {
          ...one,
          ...(projectId && !one.flowName ? { projectId } : {}),
          order: "active-order",
          limit: runLimit,
        }),
        ...OPEN_ASK_STATUSES.map((status) => gw.request("flow.runtime.asks.list", { status, limit: 200 })),
      ]);
      if (fetchId.current !== id) return;
      const builds = buildsRes.status === "fulfilled" && buildsRes.value.ok
        ? ((buildsRes.value.payload as { builds?: FlowBuildSummary[] } | undefined)?.builds ?? [])
        : null;
      let runs: FlowRun[] = [];
      let runsTotal = 0;
      let error: string | null = null;
      if (runsRes.status === "fulfilled" && runsRes.value.ok) {
        const payload = runsRes.value.payload as { runs?: FlowRun[]; total?: number } | undefined;
        runs = payload?.runs ?? [];
        runsTotal = typeof payload?.total === "number" ? payload.total : runs.length;
      } else {
        error = runsRes.status === "fulfilled"
          ? errorMessage(runsRes.value.error) ?? "Failed to load flow runs"
          : errorMessage(runsRes.reason) ?? "Failed to load flow runs";
      }
      // Asks are a refinement: a flow still lists when they cannot be read.
      const asks = askResults.flatMap((result) =>
        result.status === "fulfilled" && result.value.ok
          ? ((result.value.payload as { asks?: FlowPendingAsk[] } | undefined)?.asks ?? [])
          : []);
      setSnapshot((previous) => ({
        key,
        builds: builds ?? (previous.key === key ? previous.builds : []),
        buildsLoaded: builds !== null || (previous.key === key && previous.buildsLoaded),
        // One flow's builds come back authority first, so its accepted build is
        // in the page whatever the limit; the whole instance's may not be.
        buildsComplete: builds !== null
          ? (Boolean(one.flowName) || builds.length < buildLimit)
          : previous.key === key && previous.buildsComplete,
        runs,
        runsTotal,
        asks,
        loading: false,
        error,
      }));
    } catch (err) {
      if (fetchId.current !== id) return;
      setSnapshot((previous) => ({
        ...(previous.key === key ? previous : emptySnapshot(key)),
        loading: false,
        error: errorMessage(err) ?? "Failed to load flow activity",
      }));
    }
  }, [enabled, flowName, gw, key, projectId, runLimit, workspaceId]);

  useEffect(() => {
    void load();
    return () => {
      fetchId.current += 1;
    };
  }, [load]);

  useEffect(() => {
    if (!enabled || gw.status !== "connected") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = getOrchestrationEventStream(gw).subscribe((event) => {
      if (event.type !== "flow.run.updated" && event.type !== "flow.run.cancelled") return;
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        void load();
      }, EVENT_DEBOUNCE_MS);
    });
    return () => {
      unsubscribe();
      if (timer) clearTimeout(timer);
    };
  }, [enabled, gw, load]);

  return {
    builds: current.builds,
    buildsLoaded: current.buildsLoaded,
    buildsComplete: current.buildsComplete,
    runs: current.runs,
    runsTotal: current.runsTotal,
    asks: current.asks,
    // Nothing is fetched while scope is unresolved or the gateway is away, so
    // nothing is loading either (an idle spinner would never stop).
    loading: current.loading && enabled && gw.status === "connected",
    error: current.error,
    refresh: load,
  };
}
