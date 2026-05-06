import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { GatewayContext } from "@/gateway/store";
import type { GatewayClient } from "@/gateway/client";

export type FlowProviderState = "draft" | "active" | "disabled";
export type FlowProviderKind = "cron" | "poller" | "webhook" | "listener" | "channel-message";
export type FlowProviderManagedBy = "compiled-artifact" | "channel-adapter";

export interface FlowProvider {
  id: string;
  workspaceId: string;
  name: string;
  description: string | null;
  path: string;
  kind: FlowProviderKind;
  state: FlowProviderState;
  manifestHash: string;
  manifest: Record<string, unknown>;
  artifact?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  approvedAt: string | null;
  approvedBy: string | null;
  lastError: string | null;
  managedBy: FlowProviderManagedBy;
}

export interface FlowProviderEvent {
  id: string;
  providerId: string;
  workspaceId: string;
  eventType: string;
  eventHash: string;
  dedupeKey: string | null;
  payload: unknown;
  state: FlowProviderState;
  matchedFlowNames: string[];
  startedRunIds: string[];
  droppedReason: string | null;
  occurredAt: string | null;
  createdAt: string;
}

export type FlowProviderRunStatus = "running" | "completed" | "failed" | "stopped";

export interface FlowProviderRun {
  id: string;
  providerId: string;
  workspaceId: string;
  status: FlowProviderRunStatus;
  kind: FlowProviderKind;
  pid: number | null;
  command: Record<string, unknown>;
  startedAt: string;
  stoppedAt: string | null;
  lastHeartbeatAt: string | null;
  restartCount: number;
  stdout: string;
  stderr: string;
  lastError: string | null;
}

export type ProviderApprovalSeverity = "pass" | "warn" | "block";

export interface ProviderApprovalCheck {
  id: string;
  label: string;
  severity: ProviderApprovalSeverity;
  message: string;
}

export interface ProviderApprovalMatchingFlow {
  id: string;
  flowName: string;
  flowPath: string;
  state: string;
  type: string;
  matchedEventTypes: string[];
}

export interface ProviderApprovalSummary {
  provider: FlowProvider;
  ready: boolean;
  checks: ProviderApprovalCheck[];
  matchingFlows: ProviderApprovalMatchingFlow[];
  recentRuns: FlowProviderRun[];
  recentEvents: FlowProviderEvent[];
  eventTypes: string[];
  requiredCredentials: string[];
  allowedHosts: string[];
  hasProviderScript: boolean;
  hasBuildReport: boolean;
  hasSuccessfulSample: boolean;
}

export function useFlowProviders(params: { workspaceId?: string; state?: FlowProviderState } = {}) {
  const gw = useContext(GatewayContext);
  const [providers, setProviders] = useState<FlowProvider[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const fetchId = useRef(0);
  const { workspaceId, state } = params;

  const load = useCallback(async () => {
    if (gw.status !== "connected") return;
    const id = ++fetchId.current;
    setLoading(true);
    setError(null);
    try {
      const res = await gw.request("flow.providers.list", {
        ...(workspaceId ? { workspaceId } : {}),
        ...(state ? { state } : {}),
      });
      if (fetchId.current !== id) return;
      if (res.ok && res.payload) {
        const payload = res.payload as { providers?: FlowProvider[] };
        setProviders(payload.providers ?? []);
      } else {
        setError(errorMessage(res.error) ?? "Failed to load providers");
      }
    } catch (e) {
      if (fetchId.current !== id) return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (fetchId.current === id) setLoading(false);
    }
  }, [gw, workspaceId, state]);

  useEffect(() => {
    void load();
  }, [load]);

  return { providers, loading, error, refresh: load };
}

export async function listProviderEvents(
  gw: GatewayClient,
  providerId: string,
): Promise<{ ok: boolean; events?: FlowProviderEvent[]; error?: string }> {
  try {
    const res = await gw.request("flow.events.list", { providerId, limit: 20 });
    if (!res.ok) return { ok: false, error: errorMessage(res.error) };
    const payload = res.payload as { events?: FlowProviderEvent[] } | undefined;
    return { ok: true, events: payload?.events ?? [] };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function setProviderState(
  gw: GatewayClient,
  providerId: string,
  state: FlowProviderState,
  options: { overrideApproval?: boolean } = {},
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await gw.request("flow.providers.setState", {
      providerId,
      state,
      ...(options.overrideApproval ? { overrideApproval: true } : {}),
    });
    return res.ok ? { ok: true } : { ok: false, error: errorMessage(res.error) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function getProviderApproval(
  gw: GatewayClient,
  providerId: string,
): Promise<{ ok: boolean; approval?: ProviderApprovalSummary; error?: string }> {
  try {
    const res = await gw.request("flow.providers.approval", { providerId });
    if (!res.ok) return { ok: false, error: errorMessage(res.error) };
    return { ok: true, approval: res.payload as ProviderApprovalSummary };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function listProviderRuns(
  gw: GatewayClient,
  providerId: string,
): Promise<{ ok: boolean; runs?: FlowProviderRun[]; error?: string }> {
  try {
    const res = await gw.request("flow.providers.runs", { providerId, limit: 10 });
    if (!res.ok) return { ok: false, error: errorMessage(res.error) };
    const payload = res.payload as { runs?: FlowProviderRun[] } | undefined;
    return { ok: true, runs: payload?.runs ?? [] };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function sampleProvider(
  gw: GatewayClient,
  providerId: string,
): Promise<{ ok: boolean; run?: FlowProviderRun; error?: string }> {
  try {
    const res = await gw.request("flow.providers.sample", { providerId });
    if (!res.ok) return { ok: false, error: errorMessage(res.error) };
    const payload = res.payload as { run?: FlowProviderRun } | undefined;
    return { ok: true, run: payload?.run };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function startProvider(
  gw: GatewayClient,
  providerId: string,
): Promise<{ ok: boolean; run?: FlowProviderRun; error?: string }> {
  try {
    const res = await gw.request("flow.providers.start", { providerId });
    if (!res.ok) return { ok: false, error: errorMessage(res.error) };
    const payload = res.payload as { run?: FlowProviderRun } | undefined;
    return { ok: true, run: payload?.run };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function stopProvider(
  gw: GatewayClient,
  providerId: string,
): Promise<{ ok: boolean; run?: FlowProviderRun; error?: string }> {
  try {
    const res = await gw.request("flow.providers.stop", { providerId });
    if (!res.ok) return { ok: false, error: errorMessage(res.error) };
    const payload = res.payload as { run?: FlowProviderRun } | undefined;
    return { ok: true, run: payload?.run };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function killAllProviders(
  gw: GatewayClient,
): Promise<{ ok: boolean; disabled?: number; error?: string }> {
  try {
    const res = await gw.request("flow.providers.killAll", {});
    if (!res.ok) return { ok: false, error: errorMessage(res.error) };
    const payload = res.payload as { disabled?: number } | undefined;
    return { ok: true, disabled: payload?.disabled };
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
