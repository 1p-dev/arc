/**
 * The flow provider vocabulary: the three lifecycle states, the provider kinds,
 * who owns a row, and the three persisted shapes.
 *
 * Split out of `provider-registry.ts` (series 17B-e) because it is the part
 * eleven plugin modules and the seam's ambient mirror both describe, and a type
 * file with no imports is the one piece that can be read without the store.
 * Bodies are verbatim from the original.
 */
export type FlowProviderKind = "cron" | "poller" | "webhook" | "listener" | "channel-message";
export type FlowProviderState = "draft" | "active" | "disabled";

/**
 * Who owns the lifecycle of this provider row.
 *
 * - `compiled-artifact` — written by the Flowdown compiler, supervised by
 *   `flowProviderSupervisor`. Standard provider lifecycle (draft →
 *   approval → active). Default for legacy rows.
 * - `channel-adapter` — reflects an EasyClaw channel adapter from
 *   `openclaw.json`. Reconciled from config by
 *   `channelProviderReconciler`. State follows the adapter's enabled
 *   flag. Cannot be started/stopped/sampled by the platform — the
 *   channel adapter is supervised by EasyClaw core.
 */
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

export interface EmitFlowProviderEventParams {
  providerId: string;
  type: string;
  payload: unknown;
  dedupeKey?: string | null;
  occurredAt?: string | null;
  matchedFlowNames?: string[];
  startedRunIds?: string[];
  droppedReason?: string | null;
}
