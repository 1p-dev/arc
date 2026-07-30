import { createHash } from "node:crypto";
import nodePath from "node:path";
import type { SQLInputValue } from "node:sqlite";
import { getDb } from "./db.js";
import type { TriggerDeclaration } from "../../flowdown/lib/types.js";
import { inferTriggerType } from "../../flowdown/lib/triggerInference.js";
import {
  computeFlowSourceHash,
  getLatestSuccessfulFlowBuild,
  type FlowBuild,
} from "./flowBuildRegistry.js";

export type FlowTriggerRuntimeState = "active" | "draft" | "disabled" | "unregistered";

export function flowTriggerRequiresStagedActivation(value: unknown): boolean {
  if (!isPlainObject(value)) return true;
  const declaration = isPlainObject(value.declaration) ? value.declaration : value;
  const typeValue = typeof declaration.type === "string" ? declaration.type : value.type;
  const type = typeof typeValue === "string" ? typeValue.trim().toLowerCase() : "";
  const eventType = typeof declaration.eventType === "string"
    ? declaration.eventType.trim().toLowerCase()
    : "";
  const providerName = typeof declaration.providerName === "string"
    ? declaration.providerName.trim().toLowerCase()
    : "";
  if (type === "manual") return false;
  if (type === "cron" || eventType === "schedule.fired" || providerName.startsWith("cron")) {
    return false;
  }
  return true;
}

export function defaultFlowTriggerRegistrationState(value: unknown): FlowTriggerRuntimeState {
  return flowTriggerRequiresStagedActivation(value) ? "disabled" : "active";
}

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
  if (compiled.authoritative) return compiled.subscriptions;
  // Legacy accepted builds predate compiler-owned trigger contracts. Preserve
  // their source-derived runtime state while keeping brand-new, unbuilt
  // external declarations staged disabled.
  const legacyDefaultState = compiled.legacyFallbackAllowed ? "active" : undefined;
  const forceExternalStaging = !compiled.legacyFallbackAllowed;
  const declarations = params.declarations ?? [];
  if (declarations.length > 0) {
    return declarations.map((declaration, index) => subscriptionFromDeclaration({
      ...params,
      declaration,
      index,
      registeredAt,
      defaultState: legacyDefaultState,
      forceExternalStaging,
    }));
  }
  if (!triggerText) return [];
  return [subscriptionFromPlainText({
    ...params,
    triggerText,
    registeredAt,
    defaultState: legacyDefaultState,
    forceExternalStaging,
  })];
}

function subscriptionsFromLatestAcceptedBuild(params: {
  workspaceId: string;
  flowName: string;
  flowPath: string;
  registeredAt: number;
}): {
  authoritative: boolean;
  legacyFallbackAllowed: boolean;
  subscriptions: FlowTriggerSubscription[];
} {
  const build = getLatestSuccessfulFlowBuild({
    workspaceId: params.workspaceId,
    flowName: params.flowName,
  });
  if (!build) {
    return {
      authoritative: false,
      legacyFallbackAllowed: false,
      subscriptions: [],
    };
  }

  const compileReport = isPlainObject(build.compileReport) ? build.compileReport : {};
  // An accepted empty array is a complete replacement contract, not absence
  // of compiler authority. Only legacy rows with no array may fall back to
  // inferred/source declarations.
  const authoritative = Array.isArray(compileReport.triggerSubscriptions);
  if (!authoritative) {
    return {
      authoritative: false,
      legacyFallbackAllowed: legacyBuildMatchesCurrentFlow(build, params.flowPath),
      subscriptions: [],
    };
  }

  return {
    authoritative: true,
    legacyFallbackAllowed: false,
    subscriptions: subscriptionsFromAcceptedBuild({ ...params, build }),
  };
}

function subscriptionsFromAcceptedBuild(params: {
  workspaceId: string;
  flowName: string;
  flowPath: string;
  registeredAt: number;
  build: Pick<FlowBuild, "artifactAvailable" | "compileReport" | "sourceHash">;
}): FlowTriggerSubscription[] {
  if (!params.build.artifactAvailable) return [];

  const currentHash = computeFlowSourceHash(params.flowPath);
  if (params.build.sourceHash && currentHash && params.build.sourceHash !== currentHash) return [];
  if (params.build.sourceHash && !currentHash) return [];

  const compileReport = isPlainObject(params.build.compileReport) ? params.build.compileReport : {};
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
  acceptedBuild?: Pick<FlowBuild, "artifactAvailable" | "compileReport" | "sourceHash">;
}): FlowTriggerSubscription[] {
  const registeredAt = Date.now();
  const subscriptions = params.acceptedBuild
    ? subscriptionsFromAcceptedBuild({
        workspaceId: params.workspaceId,
        flowName: params.flowName,
        flowPath: params.flowPath,
        registeredAt,
        build: params.acceptedBuild,
      })
    : buildFlowTriggerSubscriptions({
        workspaceId: params.workspaceId,
        flowName: params.flowName,
        flowPath: params.flowPath,
        triggerText: "",
        modifiedAt: registeredAt,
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
  return subscriptions.map((subscription) => {
    const persisted = normaliseState(getFlowTriggerState(subscription.id)?.state);
    const requiresActivation = flowTriggerRequiresStagedActivation(subscription);
    // Registration starts a new trigger lifecycle. Preserve useful delivery
    // history and counters, but do not let an error from the previous build or
    // registration block readiness for the replacement.
    const registeredSubscription = subscription.lastError
      ? { ...subscription, lastError: undefined }
      : subscription;
    return setFlowTriggerState({
      subscription: registeredSubscription,
      // Activation evidence is bound to one exact accepted build. A later
      // build therefore stages every external declaration disabled, even when
      // its stable subscription id was active before. Schedules and internal
      // triggers keep the existing explicit/persisted-state behaviour.
      state: requiresActivation
        ? "disabled"
        : params.state ?? (
            persisted && persisted !== "unregistered"
              ? persisted
              : defaultFlowTriggerRegistrationState(registeredSubscription)
          ),
    });
  });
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

export function unregisterFlowTriggerStatesForFlow(params: {
  workspaceId?: string;
  flowName: string;
  subscriptions?: FlowTriggerSubscription[];
}): number {
  const db = getDb();
  const now = Date.now();
  const result = params.workspaceId
    ? db
      .prepare(
        "UPDATE flow_trigger_state SET state = 'unregistered', updatedAt = ? " +
        "WHERE workspaceId = ? AND flowName = ? AND state != 'unregistered'",
      )
      .run(now, params.workspaceId, params.flowName)
    : db
      .prepare(
        "UPDATE flow_trigger_state SET state = 'unregistered', updatedAt = ? " +
        "WHERE flowName = ? AND state != 'unregistered'",
      )
      .run(now, params.flowName);
  let removed = Number(result.changes ?? 0);

  // Older registrations could be hydrated from source/build metadata without
  // ever receiving a state row. Persist a tombstone for every currently
  // visible candidate so unregister is durable instead of defaulting back to
  // active on the next list call.
  const rows = params.workspaceId
    ? db
      .prepare("SELECT id FROM flow_trigger_state WHERE workspaceId = ? AND flowName = ?")
      .all(params.workspaceId, params.flowName)
    : db
      .prepare("SELECT id FROM flow_trigger_state WHERE flowName = ?")
      .all(params.flowName);
  const persistedIds = new Set((rows as Array<{ id: string }>).map((row) => row.id));
  for (const subscription of params.subscriptions ?? []) {
    if (subscription.flowName !== params.flowName) continue;
    if (params.workspaceId && subscription.workspaceId !== params.workspaceId) continue;
    if (persistedIds.has(subscription.id)) continue;
    setFlowTriggerState({ subscription, state: "unregistered" });
    persistedIds.add(subscription.id);
    removed += 1;
  }
  return removed;
}

function subscriptionFromPlainText(params: {
  workspaceId: string;
  flowName: string;
  flowPath: string;
  triggerText: string;
  registeredAt: number;
  defaultState?: FlowTriggerRuntimeState;
  forceExternalStaging?: boolean;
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
    defaultState: params.defaultState,
    forceExternalStaging: params.forceExternalStaging,
  });
}

function subscriptionFromDeclaration(params: {
  workspaceId: string;
  flowName: string;
  flowPath: string;
  declaration: TriggerDeclaration;
  index: number;
  registeredAt: number;
  defaultState?: FlowTriggerRuntimeState;
  forceExternalStaging?: boolean;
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
    defaultState: params.defaultState,
    forceExternalStaging: params.forceExternalStaging,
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
  defaultState?: FlowTriggerRuntimeState;
  forceExternalStaging?: boolean;
}): FlowTriggerSubscription {
  const state = getFlowTriggerState(params.id);
  let persistedState = normaliseState(state?.state);
  if (
    persistedState === "active"
    && params.forceExternalStaging
    && flowTriggerRequiresStagedActivation(params)
  ) {
    getDb().prepare(
      "UPDATE flow_trigger_state SET state = 'disabled', updatedAt = ? WHERE id = ? AND state = 'active'",
    ).run(Date.now(), params.id);
    persistedState = "disabled";
  }
  // Source-derived external subscriptions can exist before any artifact has
  // been accepted. Keep them inert by default; accepted-build registration
  // persists the deliberate staged state, and activation readiness is the
  // only path that can later make them active.
  const runtimeState = persistedState
    ?? params.defaultState
    ?? defaultFlowTriggerRegistrationState(params);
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
  return value === "active" || value === "draft" || value === "disabled" || value === "unregistered"
    ? value
    : null;
}

function legacyBuildMatchesCurrentFlow(
  build: Pick<FlowBuild, "artifactAvailable" | "flowPath" | "sourceHash">,
  flowPath: string,
): boolean {
  if (!build.artifactAvailable || !build.sourceHash) return false;
  const currentHash = computeFlowSourceHash(flowPath);
  if (!currentHash || currentHash !== build.sourceHash) return false;
  const expected = nodePath.resolve(flowPath);
  const actual = nodePath.resolve(build.flowPath);
  return process.platform === "win32"
    ? expected.toLowerCase() === actual.toLowerCase()
    : expected === actual;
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
