// Gateway hooks for Flowdown v2 compiled-artifact run listing + live
// event-stream subscriptions.

import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { GatewayContext } from "@/gateway/store";
import { getOrchestrationEventStream } from "@/gateway/orchestrationEvents";
import type { GatewayClient } from "@/gateway/client";
import type { FlowRun, FlowRunStatus } from "@flowdown/types.js";

export type { FlowRun, FlowRunStatus };

interface ListParams {
  workspaceId?: string;
  projectId?: string;
  status?: FlowRunStatus | FlowRunStatus[];
  limit?: number;
  offset?: number;
}

interface RunsSnapshot {
  key: string;
  runs: FlowRun[];
  total: number;
  loading: boolean;
  error: string | null;
}

export function useFlowRuns(params: ListParams = {}) {
  const gw = useContext(GatewayContext);
  // Stringify the status arg so useCallback's deps are stable regardless of
  // whether the caller passes a string or a new array each render.
  const statusKey = Array.isArray(params.status) ? params.status.join(",") : (params.status ?? "");
  const { workspaceId, projectId, limit, offset } = params;
  const queryKey = [workspaceId, projectId, statusKey, limit, offset]
    .map((value) => value ?? "")
    .join("\u0000");
  const [snapshot, setSnapshot] = useState<RunsSnapshot>(() => ({
    key: queryKey,
    runs: [],
    total: 0,
    loading: true,
    error: null,
  }));
  const fetchId = useRef(0);
  // Scope changes are reflected during render, before the replacement request
  // starts, so rows and counts from the previous project never flash.
  const current = snapshot.key === queryKey
    ? snapshot
    : { key: queryKey, runs: [], total: 0, loading: true, error: null };

  const load = useCallback(async () => {
    if (gw.status !== "connected") return;
    const id = ++fetchId.current;
    setSnapshot((previous) => previous.key === queryKey
      ? { ...previous, loading: true, error: null }
      : { key: queryKey, runs: [], total: 0, loading: true, error: null });
    try {
      const statusParam = Array.isArray(params.status) ? params.status : params.status;
      const res = await gw.request("flow.runs.list", {
        ...(workspaceId ? { workspaceId } : {}),
        ...(projectId ? { projectId } : {}),
        ...(statusParam ? { status: statusParam } : {}),
        ...(limit ? { limit } : {}),
        ...(offset ? { offset } : {}),
      });
      if (fetchId.current !== id) return;
      if (res.ok && res.payload) {
        const p = res.payload as { runs?: FlowRun[]; total?: number };
        setSnapshot({
          key: queryKey,
          runs: p.runs ?? [],
          total: typeof p.total === "number" ? p.total : (p.runs?.length ?? 0),
          loading: false,
          error: null,
        });
      } else {
        setSnapshot({
          key: queryKey,
          runs: [],
          total: 0,
          loading: false,
          error: errorMessage(res.error) ?? "Failed to load flow runs",
        });
      }
    } catch (e) {
      if (fetchId.current !== id) return;
      setSnapshot({
        key: queryKey,
        runs: [],
        total: 0,
        loading: false,
        error: e instanceof Error ? e.message : String(e),
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gw, workspaceId, projectId, statusKey, limit, offset, queryKey]);

  useEffect(() => {
    void load();
    return () => {
      fetchId.current += 1;
    };
  }, [load]);

  // Live updates: any flow.run.* event = refetch. The orchestration stream
  // polls every 2.5s server-side, so new runs/transitions land within a few
  // seconds without us needing our own timer.
  useEffect(() => {
    if (gw.status !== "connected") return;
    const stream = getOrchestrationEventStream(gw);
    const unsub = stream.subscribe((ev) => {
      if (ev.type === "flow.run.updated" || ev.type === "flow.run.cancelled") {
        void load();
      }
    });
    return unsub;
  }, [gw, load]);

  return {
    runs: current.runs,
    total: current.total,
    loading: current.loading,
    error: current.error,
    refresh: load,
  };
}

/**
 * Active-run count for the sidebar badge. Subscribes to the same stream;
 * returns just the number so the Sidebar doesn't re-render on every run
 * snapshot update.
 */
export function useActiveFlowRunCount(): number {
  const { runs } = useFlowRuns({
    status: ["running", "suspended", "awaiting_child"],
    limit: 200,
  });
  return runs.length;
}

export async function cancelFlowRun(
  gw: GatewayClient,
  runId: string,
  reason?: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await gw.request("flow.runs.stop", {
      runId,
      ...(reason ? { reason } : {}),
    });
    if (!res.ok) return { ok: false, error: errorMessage(res.error) };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

function errorMessage(err: unknown): string | undefined {
  if (!err) return undefined;
  if (typeof err === "string") return err;
  if (typeof err === "object" && err && "message" in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}
