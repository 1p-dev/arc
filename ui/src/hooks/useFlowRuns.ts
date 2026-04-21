// Gateway hooks for Flowdown run listing + live event-stream subscriptions.
//
// Data: `flowdown.listRuns` gateway method returns run snapshots; the engine
// publishes `flow.run.updated` / `flow.run.cancelled` events to the
// orchestration event stream on every transition. We subscribe and refetch
// on any event -- cheap, avoids stale lists, no websocket needed.

import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { GatewayContext } from "@/gateway/store";
import { getOrchestrationEventStream } from "@/gateway/orchestrationEvents";
import type { GatewayClient } from "@/gateway/client";
import type { FlowRun, FlowRunStatus } from "@flowdown/types.js";

export type { FlowRun, FlowRunStatus };

interface ListParams {
  workspaceId?: string;
  status?: FlowRunStatus | FlowRunStatus[];
  limit?: number;
  offset?: number;
}

export function useFlowRuns(params: ListParams = {}) {
  const gw = useContext(GatewayContext);
  const [runs, setRuns] = useState<FlowRun[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const fetchId = useRef(0);

  // Stringify the status arg so useCallback's deps are stable regardless of
  // whether the caller passes a string or a new array each render.
  const statusKey = Array.isArray(params.status) ? params.status.join(",") : (params.status ?? "");
  const { workspaceId, limit, offset } = params;

  const load = useCallback(async () => {
    if (gw.status !== "connected") return;
    const id = ++fetchId.current;
    setLoading(true);
    setError(null);
    try {
      const statusParam = Array.isArray(params.status) ? params.status : params.status;
      const res = await gw.request("flowdown.listRuns", {
        ...(workspaceId ? { workspaceId } : {}),
        ...(statusParam ? { status: statusParam } : {}),
        ...(limit ? { limit } : {}),
        ...(offset ? { offset } : {}),
      });
      if (fetchId.current !== id) return;
      if (res.ok && res.payload) {
        const p = res.payload as { runs?: FlowRun[]; total?: number };
        setRuns(p.runs ?? []);
        setTotal(typeof p.total === "number" ? p.total : (p.runs?.length ?? 0));
      } else {
        setError(errorMessage(res.error) ?? "Failed to load flow runs");
      }
    } catch (e) {
      if (fetchId.current !== id) return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (fetchId.current === id) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gw, workspaceId, statusKey, limit, offset]);

  useEffect(() => {
    void load();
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

  return { runs, total, loading, error, refresh: load };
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
    const res = await gw.request("flowdown.cancelRun", {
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
