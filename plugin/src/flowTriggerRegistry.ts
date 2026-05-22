import { createHash } from "node:crypto";
import type { SQLInputValue } from "node:sqlite";
import { getDb } from "./db.js";
import type { TriggerDeclaration } from "../../flowdown/lib/types.js";
import { inferTriggerType } from "../../flowdown/lib/triggerInference.js";
import { computeFlowSourceHash, getLatestSuccessfulFlowBuild } from "./flowBuildRegistry.js";

export type FlowTriggerRuntimeState = "active" | "draft" | "disabled";

export interface FlowTriggerSubscription {
  id: string;
  subscriptionId: string;
  flowName: string;
  flowPath: string;
  workspaceId: string;
  type: string;
  state: FlowTriggerRuntimeState;
  declaration: Record<string, unknown>;
  registeredAt: number;
  lastFiredAt?: number;
  lastRunId?: string;
  lastError?: string;
  fireCount: number;
  nextFireAt: number | null;
}

interface FlowTriggerStateRow {
  id: string;
  workspaceId: string;
  flowName: string;
  flowPath: string;
  state: string;
  fireCount: number;
  lastFiredAt: number | null;
  lastRunId: string | null;
  lastError: string | null;
  registeredAt: number;
  updatedAt: number;
}

function sql(value: unknown): SQLInputValue {
  return (value === undefined ? null : value) as SQLInputValue;
}

export function buildFlowTriggerSubscriptions(params: {
  workspaceId: string;
  flowName: string;
  flowPath: string;
  triggerText: string;
  declarations?: TriggerDeclaration[];
  modifiedAt?: number;
}): FlowTriggerSubscription[] {
  const triggerText = params.triggerText.trim();
  const registeredAt = Math.trunc(params.modifiedAt || Date.now());
  const compiled = subscriptionsFromLatestAcceptedBuild({ ...params, registeredAt });
  if (compiled.length > 0) return compiled;
  const declarations = params.declarations ?? [];
  if (declarations.length > 0) {
    return declarations.map((declaration, index) => subscriptionFromDeclaration({
      ...params,
      declaration,
      index,
      registeredAt,
    }));
  }
  if (!triggerText) return [];
  return [subscriptionFromPlainText({ ...params, triggerText, registeredAt })];
}

function subscriptionsFromLatestAcceptedBuild(params: {
  workspaceId: string;
  flowName: string;
  flowPath: string;
  registeredAt: number;
}): FlowTriggerSubscription[] {
  const build = getLatestSuccessfulFlowBuild({
    workspaceId: params.workspaceId,
    flowName: params.flowName,
  });
  if (!build?.artifactAvailable) return [];

  const currentHash = computeFlowSourceHash(params.flowPath);
  if (build.sourceHash && currentHash && build.sourceHash !== currentHash) return [];
  if (build.sourceHash && !currentHash) return [];

  const compileReport = isPlainObject(build.compileReport) ? build.compileReport : {};
  const rawSubscriptions = Array.isArray(compileReport.triggerSubscriptions)
    ? compileReport.triggerSubscriptions
    : [];
  if (rawSubscriptions.length === 0) return [];

  return rawSubscriptions
    .map((raw, index) => subscriptionFromCompiledContract({
      workspaceId: params.workspaceId,
      flowName: params.flowName,
      flowPath: params.flowPath,
      contract: raw,
      index,
      registeredAt: params.registeredAt,
    }))
    .filter((subscription): subscription is FlowTriggerSubscription => Boolean(subscription));
}

export function getFlowTriggerState(id: string): FlowTriggerStateRow | null {
  const row = getDb()
    .prepare("SELECT * FROM flow_trigger_state WHERE id = ?")
    .get(id) as FlowTriggerStateRow | undefined;
  return row ?? null;
}

export function setFlowTriggerState(params: {
  subscription: FlowTriggerSubscription;
  state: FlowTriggerRuntimeState;
}): FlowTriggerSubscription {
  const now = Date.now();
  upsertFlowTriggerState({
    id: params.subscription.id,
    workspaceId: params.subscription.workspaceId,
    flowName: params.subscription.flowName,
    flowPath: params.subscription.flowPath,
    state: params.state,
    fireCount: params.subscription.fireCount,
    lastFiredAt: params.subscription.lastFiredAt ?? null,
    lastRunId: params.subscription.lastRunId ?? null,
    lastError: params.subscription.lastError ?? null,
    registeredAt: params.subscription.registeredAt,
    updatedAt: now,
  });
  return { ...params.subscription, state: params.state };
}

export function registerFlowTriggerStatesForFlow(params: {
  workspaceId: string;
  flowName: string;
  flowPath: string;
  state?: FlowTriggerRuntimeState;
}): FlowTriggerSubscription[] {
  const subscriptions = buildFlowTriggerSubscriptions({
    workspaceId: params.workspaceId,
    flowName: params.flowName,
    flowPath: params.flowPath,
    triggerText: "",
    modifiedAt: Date.now(),
  });
  // Stale-row sweep: delete every existing row for this flow before
  // inserting the new manifest's rows. Without this, a build that
  // removes or renames a trigger leaves orphan rows behind that show
  // up in the UI with "recompile and accept" errors forever, and
  // workers learn to clean them by hand (which goes wrong on the
  // compile-worker surface where flow_triggers_* collapses to
  // flow_build). Accepting a new build IS the cleanup signal.
  const db = getDb();
  const newIds = new Set(subscriptions.map((s) => s.id));
  const stale = db
    .prepare("SELECT id FROM flow_trigger_state WHERE workspaceId = ? AND flowName = ?")
    .all(params.workspaceId, params.flowName) as Array<{ id: string }>;
  for (const row of stale) {
    if (!newIds.has(row.id)) {
      db.prepare("DELETE FROM flow_trigger_state WHERE id = ?").run(row.id);
    }
  }
  return subscriptions.map((subscription) => setFlowTriggerState({
    subscription,
    state: params.state ?? subscription.state ?? "active",
  }));
}

export function recordFlowTriggerFire(params: {
  subscription: FlowTriggerSubscription;
  runId?: string | null;
  error?: string | null;
}): FlowTriggerSubscription {
  const now = Date.now();
  const current = getFlowTriggerState(params.subscription.id);
  const fireCount = Number(current?.fireCount ?? params.subscription.fireCount ?? 0) + 1;
  const state = normaliseState(current?.state) ?? params.subscription.state;
  upsertFlowTriggerState({
    id: params.subscription.id,
    workspaceId: params.subscription.workspaceId,
    flowName: params.subscription.flowName,
    flowPath: params.subscription.flowPath,
    state,
    fireCount,
    lastFiredAt: now,
    lastRunId: params.runId ?? null,
    lastError: params.error ?? null,
    registeredAt: current?.registeredAt ?? params.subscription.registeredAt,
    updatedAt: now,
  });
  return {
    ...params.subscription,
    state,
    fireCount,
    lastFiredAt: now,
    lastRunId: params.runId ?? undefined,
    lastError: params.error ?? undefined,
  };
}

export function disableFlowTriggers(subscriptions: FlowTriggerSubscription[]): number {
  let disabled = 0;
  for (const subscription of subscriptions) {
    if (subscription.state === "disabled") continue;
    setFlowTriggerState({ subscription, state: "disabled" });
    disabled += 1;
  }
  return disabled;
}

export function deleteFlowTriggerStateForFlow(params: {
  workspaceId?: string;
  flowName: string;
}): number {
  const db = getDb();
  if (params.workspaceId) {
    const result = db
      .prepare("DELETE FROM flow_trigger_state WHERE workspaceId = ? AND flowName = ?")
      .run(params.workspaceId, params.flowName);
    return Number(result.changes ?? 0);
  }
  const result = db
    .prepare("DELETE FROM flow_trigger_state WHERE flowName = ?")
    .run(params.flowName);
  return Number(result.changes ?? 0);
}

function subscriptionFromPlainText(params: {
  workspaceId: string;
  flowName: string;
  flowPath: string;
  triggerText: string;
  registeredAt: number;
}): FlowTriggerSubscription {
  const type = inferTriggerType(params.triggerText);
  const declaration: Record<string, unknown> = {
    description: params.triggerText,
  };
  if (type === "cron") declaration.scheduleText = params.triggerText;
  if (type === "event") declaration.eventText = params.triggerText;
  return hydrateSubscription({
    id: makeSubscriptionId(params.workspaceId, params.flowName, params.flowPath, "plain"),
    workspaceId: params.workspaceId,
    flowName: params.flowName,
    flowPath: params.flowPath,
    type,
    declaration,
    registeredAt: params.registeredAt,
  });
}

function subscriptionFromDeclaration(params: {
  workspaceId: string;
  flowName: string;
  flowPath: string;
  declaration: TriggerDeclaration;
  index: number;
  registeredAt: number;
}): FlowTriggerSubscription {
  const raw = params.declaration.raw ?? {};
  const type = typeof raw.type === "string"
    ? raw.type
    : typeof params.declaration.type === "string"
      ? params.declaration.type
      : "event";
  return hydrateSubscription({
    id: makeSubscriptionId(
      params.workspaceId,
      params.flowName,
      params.flowPath,
      `${params.index}:${JSON.stringify(raw)}`,
    ),
    workspaceId: params.workspaceId,
    flowName: params.flowName,
    flowPath: params.flowPath,
    type,
    declaration: raw,
    registeredAt: params.registeredAt,
  });
}

function subscriptionFromCompiledContract(params: {
  workspaceId: string;
  flowName: string;
  flowPath: string;
  contract: unknown;
  index: number;
  registeredAt: number;
}): FlowTriggerSubscription | null {
  if (!isPlainObject(params.contract)) return null;
  const type = normaliseCompiledSubscriptionType(params.contract);
  const declaration = compiledContractToDeclaration(params.contract);
  if (!declaration) return null;
  return hydrateSubscription({
    id: makeSubscriptionId(
      params.workspaceId,
      params.flowName,
      params.flowPath,
      `compiled:${params.index}:${JSON.stringify(declaration)}`,
    ),
    workspaceId: params.workspaceId,
    flowName: params.flowName,
    flowPath: params.flowPath,
    type,
    declaration,
    registeredAt: params.registeredAt,
  });
}

function normaliseCompiledSubscriptionType(contract: Record<string, unknown>): string {
  const kind = typeof contract.kind === "string" ? contract.kind.trim().toLowerCase() : "";
  const eventType = typeof contract.eventType === "string" ? contract.eventType.trim().toLowerCase() : "";
  if (kind === "cron" || kind === "webhook" || kind === "poller" || kind === "manual") return kind;
  if (eventType || kind === "event") return "event";
  return "event";
}

function compiledContractToDeclaration(contract: Record<string, unknown>): Record<string, unknown> | null {
  const kind = typeof contract.kind === "string" ? contract.kind.trim().toLowerCase() : "event";
  const eventType = typeof contract.eventType === "string" ? contract.eventType.trim() : undefined;
  const channel = typeof contract.channel === "string" ? contract.channel.trim() : undefined;
  const provider = typeof contract.provider === "string" ? contract.provider.trim() : undefined;
  const filter = isPlainObject(contract.filter) ? { ...contract.filter } : {};

  if (eventType === "channel.message" || kind === "event") {
    if (eventType === "channel.message") {
      filter.source = "channel";
      filter.messageType = typeof filter.messageType === "string" ? filter.messageType : "text";
      if (channel) filter.channel = channel;
    }
    if (provider && !filter.provider) filter.provider = provider;
  }

  const declaration: Record<string, unknown> = {
    ...contract,
    type: normaliseCompiledSubscriptionType(contract),
    source: "compiled-build",
  };
  if (Object.keys(filter).length > 0) declaration.filter = filter;
  return declaration;
}

function hydrateSubscription(params: {
  id: string;
  workspaceId: string;
  flowName: string;
  flowPath: string;
  type: string;
  declaration: Record<string, unknown>;
  registeredAt: number;
}): FlowTriggerSubscription {
  const state = getFlowTriggerState(params.id);
  const runtimeState = normaliseState(state?.state) ?? "active";
  const registeredAt = state?.registeredAt && state.registeredAt > 0
    ? state.registeredAt
    : params.registeredAt;
  return {
    id: params.id,
    subscriptionId: params.id,
    workspaceId: params.workspaceId,
    flowName: params.flowName,
    flowPath: params.flowPath,
    type: params.type,
    state: runtimeState,
    declaration: params.declaration,
    registeredAt,
    fireCount: Number(state?.fireCount ?? 0),
    lastFiredAt: state?.lastFiredAt ?? undefined,
    lastRunId: state?.lastRunId ?? undefined,
    lastError: state?.lastError ?? undefined,
    nextFireAt: null,
  };
}

function upsertFlowTriggerState(row: FlowTriggerStateRow): void {
  getDb().prepare(
    `INSERT INTO flow_trigger_state (
      id, workspaceId, flowName, flowPath, state, fireCount,
      lastFiredAt, lastRunId, lastError, registeredAt, updatedAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      workspaceId = excluded.workspaceId,
      flowName = excluded.flowName,
      flowPath = excluded.flowPath,
      state = excluded.state,
      fireCount = excluded.fireCount,
      lastFiredAt = excluded.lastFiredAt,
      lastRunId = excluded.lastRunId,
      lastError = excluded.lastError,
      registeredAt = excluded.registeredAt,
      updatedAt = excluded.updatedAt`,
  ).run(
    sql(row.id),
    sql(row.workspaceId),
    sql(row.flowName),
    sql(row.flowPath),
    sql(row.state),
    sql(row.fireCount),
    sql(row.lastFiredAt),
    sql(row.lastRunId),
    sql(row.lastError),
    sql(row.registeredAt),
    sql(row.updatedAt),
  );
}

function normaliseState(value: unknown): FlowTriggerRuntimeState | null {
  return value === "active" || value === "draft" || value === "disabled" ? value : null;
}

function makeSubscriptionId(workspaceId: string, flowName: string, flowPath: string, key: string): string {
  const hash = createHash("sha256")
    .update(`${workspaceId}\u0000${flowName}\u0000${flowPath}\u0000${key}`, "utf8")
    .digest("hex")
    .slice(0, 32);
  return `flow_trigger_${hash}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
