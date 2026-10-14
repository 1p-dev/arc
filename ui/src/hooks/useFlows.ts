// Runtime hooks for the Flows Library (flow definitions + their
// registered trigger subscriptions).
//
// Data: `flowdown.listFlows` returns every parsed FLOW.md across every
// workspace, joined with the live subscription registry. No live event
// stream yet -- subscriptions don't emit change events today, so this
// hook exposes a manual refresh. The tabbed Flows page also refetches
// on tab-switch to Library.

import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { GatewayContext } from "@/gateway/store";
import type { GatewayClient } from "@/gateway/client";
import type { FlowShape } from "@flowdown/types.js";

export interface FlowTriggerSummary {
  subscriptionId: string;
  type: string;
  state: "active" | "draft" | "disabled";
  declaration: Record<string, unknown>;
  registeredAt: number;
  lastFiredAt?: number;
  lastRunId?: string;
  lastError?: string;
  fireCount: number;
  nextFireAt: number | null;
}

export interface FlowStepSummary {
  name: string;
  runFlows: string[];
  runSkills: string[];
  runJobs: string[];
  hasWait: boolean;
  hasAskOperator: boolean;
}

export interface FlowSummary {
  name: string;
  description: string;
  /** v6 shape (state-machine | agent | llm-stepped). Defaults to state-machine. */
  shape: FlowShape;
  path: string;
  workspaceId: string;
  workspaceName: string;
  stepCount: number;
  steps: FlowStepSummary[];
  triggers: FlowTriggerSummary[];
  unregisteredTriggerCount: number;
  /** mtime of the FLOW.md file in epoch ms. Library list is sorted desc by this. */
  modifiedAt: number;
  parseError?: string;
}

export function useFlows(params: { workspaceId?: string } = {}) {
  const gw = useContext(GatewayContext);
  const [flows, setFlows] = useState<FlowSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const fetchId = useRef(0);

  const { workspaceId } = params;

  const load = useCallback(async () => {
    if (gw.status !== "connected") return;
    const id = ++fetchId.current;
    setLoading(true);
    setError(null);
    try {
      const res = await gw.request("flowdown.listFlows", {
        ...(workspaceId ? { workspaceId } : {}),
      });
      if (fetchId.current !== id) return;
      if (res.ok && res.payload) {
        const p = res.payload as { flows?: FlowSummary[] };
        setFlows(p.flows ?? []);
      } else {
        setError(errorMessage(res.error) ?? "Failed to load flows");
      }
    } catch (e) {
      if (fetchId.current !== id) return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (fetchId.current === id) setLoading(false);
    }
  }, [gw, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  return { flows, loading, error, refresh: load };
}

// ---------------------------------------------------------------------------
// Trigger mutations (enable / disable / test-fire / kill-all)
// ---------------------------------------------------------------------------

export async function setTriggerState(
  gw: GatewayClient,
  id: string,
  state: "active" | "draft" | "disabled",
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await gw.request("flowdown.triggers.setState", { id, state });
    return res.ok ? { ok: true } : { ok: false, error: errorMessage(res.error) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Delete a flow (`flowdown.deleteFlow`): its folder under flows/, its triggers
 * and its project links. Builds and run history stay. The runtime refuses a
 * flow with a live run, a folder shared with another flow and a name two flows
 * share, and says why; that sentence is the error returned here.
 */
export async function deleteFlow(
  gw: GatewayClient,
  flow: { workspaceId: string; name: string },
): Promise<{ ok: boolean; error?: string; warnings?: string[] }> {
  try {
    const res = await gw.request("flowdown.deleteFlow", { workspaceId: flow.workspaceId, flowName: flow.name });
    if (res.ok) {
      const warnings = (res.payload as { warnings?: unknown } | undefined)?.warnings;
      return { ok: true, warnings: Array.isArray(warnings) ? warnings.map(String) : [] };
    }
    return { ok: false, error: errorMessage(res.error) ?? errorMessage(res.payload) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function testFireTrigger(
  gw: GatewayClient,
  id: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await gw.request("flowdown.triggers.testFire", { id });
    if (!res.ok) return { ok: false, error: errorMessage(res.error) };
    const payload = res.payload as { outcome?: { ok?: boolean; error?: string } } | undefined;
    if (payload?.outcome?.ok === false) {
      return { ok: false, error: payload.outcome.error ?? "Trigger did not start a run" };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function killAllTriggers(
  gw: GatewayClient,
): Promise<{ ok: boolean; disabled?: number; error?: string }> {
  try {
    const res = await gw.request("flowdown.triggers.killAll", {});
    if (!res.ok) return { ok: false, error: errorMessage(res.error) };
    const p = res.payload as { disabled?: number } | undefined;
    return { ok: true, disabled: p?.disabled };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Lightweight count hook for the Cron page chip. Fetches once on mount
 * and reports the number of cron trigger subscriptions across all flows,
 * so the Scheduled Tasks page can deep-link to the Library.
 */
export function useFlowCronCount(): number {
  const { flows } = useFlows();
  return flows.reduce(
    (n, f) => n + f.triggers.filter((t) => t.type === "cron").length,
    0,
  );
}

function errorMessage(err: unknown): string | undefined {
  if (!err) return undefined;
  if (typeof err === "string") return err;
  if (typeof err === "object" && err && "message" in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}
