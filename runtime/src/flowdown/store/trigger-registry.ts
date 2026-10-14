import { createHash } from "node:crypto";
import type { SQLInputValue } from "node:sqlite";
import { Cron } from "croner";
import { PLAYER_ONE_STATE_DIRNAME } from "../../canon/config-path.js";
import { FLOW_TRIGGER_ID_STATE_DIRNAME, LEGACY_STATE_DIRNAMES } from "../../canon/legacy-names.js";
import { isSamePath } from "../../canon/paths.js";
import { resolvePathViaExistingAncestorSync } from "../../infra/boundary-path.js";
import { getOrchestrationDb as getDb } from "../../player-one-db/orchestration-store.js";
import { computeFlowSourceHash, type FlowBuild, getLatestSuccessfulFlowBuild } from "../builds/registry.js";
import { inferTriggerType } from "../lib/triggerInference.js";
import type { TriggerDeclaration } from "../lib/types.js";
import { parseFlowInboundRouting, readRawInboundRouting } from "./inbound-routing.js";

/**
 * A held stored format (ruling 45): the config-home name a trigger id hashes
 * its path under (`heldIdPathSpelling`). Declared in `canon/legacy-names.ts`;
 * pinned by `canon/held-stored-formats.test.ts`.
 */
export { FLOW_TRIGGER_ID_STATE_DIRNAME };

export type FlowTriggerRuntimeState = "active" | "draft" | "disabled" | "unregistered";

const SCHEDULE_TYPES = new Set(["cron", "schedule"]);

/**
 * A schedule row that carries no cron expression is registered, but never
 * fired: the scheduler has nothing to read. It is kept disabled with this
 * error so the list names the one repair.
 */
export const UNSCHEDULED_CRON_TRIGGER_ERROR =
  'unscheduled: the schedule trigger row has no cron expression. Add schedule: "<minute hour day month weekday>" (and timezone) to the manifest row and recompile.';

/**
 * Whether a manifest row or a registered subscription declares a clock
 * schedule. Accepted manifests reach this in three shapes -- `kind: "cron"`,
 * `type: "schedule"`, and `eventType: "schedule.fired"` under a `cron*`
 * provider -- and every one is the same trigger: a clock the scheduler
 * owns, with no external ingress for a readiness report to certify.
 */
export function isFlowScheduleDeclaration(value: unknown): boolean {
  if (!isPlainObject(value)) {
    return false;
  }
  const declaration = isPlainObject(value.declaration) ? value.declaration : value;
  const kind = lowerString(declaration.kind) ?? lowerString(value.kind) ?? "";
  const type = lowerString(declaration.type) ?? lowerString(value.type) ?? "";
  const eventType = lowerString(declaration.eventType) ?? "";
  const providerName = lowerString(declaration.providerName) ?? "";
  return (
    SCHEDULE_TYPES.has(kind) ||
    SCHEDULE_TYPES.has(type) ||
    eventType === "schedule.fired" ||
    providerName.startsWith("cron")
  );
}

/**
 * The cron expression (and timezone) a schedule row carries, whichever key
 * the compiler used: `schedule` is canonical; `cron` and `filter.cron` are
 * read as the same thing. A source-derived row's `scheduleText` is the
 * flow's trigger sentence, not an expression, and is not read here.
 */
export function flowScheduleFromDeclaration(value: unknown): { expression: string; timezone?: string } | null {
  if (!isPlainObject(value)) {
    return null;
  }
  const declaration = isPlainObject(value.declaration) ? value.declaration : value;
  const filter = isPlainObject(declaration.filter) ? declaration.filter : {};
  const expression =
    trimmedString(declaration.schedule) ??
    trimmedString(declaration.cron) ??
    trimmedString(filter.cron) ??
    trimmedString(filter.schedule);
  if (!expression) {
    return null;
  }
  const timezone = trimmedString(declaration.timezone) ?? trimmedString(filter.timezone);
  return timezone ? { expression, timezone } : { expression };
}

/**
 * A schedule declared by a flow source that has no accepted compiled build.
 * Nothing can run it, so it registers disabled and names the one next step.
 */
export const NO_BUILD_TRIGGER_ERROR =
  "no_build: the flow has no accepted compiled build, so its triggers cannot run. Compile and accept the flow (flow_build); the accepted build registers its triggers.";

/**
 * A compiled row the registry cannot place -- no schedule, no known kind, no
 * eventType -- registers as a disabled event trigger, exactly as before the
 * schedule shapes were recognised, and says so.
 */
export const UNRECOGNISED_TRIGGER_ROW_ERROR =
  'unrecognised: the manifest trigger row is neither a schedule nor a channel, webhook, poller or event declaration, so it stays disabled. A schedule is { "kind": "cron", "schedule": "<minute hour day month weekday>", "timezone": "<IANA name>" }; external ingress carries an eventType. Fix the row and recompile.';

const KNOWN_COMPILED_KINDS = new Set(["event", "webhook", "poller", "manual"]);

/**
 * Why a trigger row cannot run, or undefined when it can. Read on load and
 * persisted at registration, so the list names the repair instead of showing
 * a silently disabled trigger. A schedule with no expression is either a
 * compiled row missing its `schedule` (recompile) or a flow source's schedule
 * sentence with no accepted build behind it (compile).
 */
export function triggerRowDiagnostic(value: unknown, options: { hasAcceptedBuild?: boolean } = {}): string | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  const declaration = isPlainObject(value.declaration) ? value.declaration : value;
  const compiled = declaration.source === "compiled-build";
  if (isFlowScheduleDeclaration(value)) {
    if (flowScheduleFromDeclaration(value)) {
      return undefined;
    }
    return compiled || options.hasAcceptedBuild ? UNSCHEDULED_CRON_TRIGGER_ERROR : NO_BUILD_TRIGGER_ERROR;
  }
  if (!compiled) {
    return undefined;
  }
  if (KNOWN_COMPILED_KINDS.has(lowerString(declaration.kind) ?? "")) {
    return undefined;
  }
  if (trimmedString(declaration.eventType)) {
    return undefined;
  }
  return UNRECOGNISED_TRIGGER_ROW_ERROR;
}

/** The two values `handling` takes. Absent is `observe`, which is the default. */
const FLOW_TRIGGER_HANDLING_VALUES = new Set(["observe", "handle"]);

/**
 * Refuse a `handling` value that is not one of the two, by name.
 *
 * At dispatch an unrecognised value reads as `observe`, because silencing an
 * agent on a typo is the one outcome nobody wants at runtime. That is the
 * right answer for a build that is already accepted and running, and the wrong
 * one for a build being accepted now: a flow author who wrote "handles" or
 * "own" meant the flow to own the message, and accepting it quietly gives them
 * a flow that looks armed and behaves as though the field were never there.
 * So the check is here, at acceptance, where it can still be fixed.
 */
function assertTriggerRowHandlingAcceptable(row: Record<string, unknown>, at: string): void {
  const declaration = isPlainObject(row.declaration) ? row.declaration : row;
  for (const candidate of new Set([row.handling, declaration.handling])) {
    if (candidate === undefined || candidate === null) {
      continue;
    }
    if (typeof candidate !== "string" || !FLOW_TRIGGER_HANDLING_VALUES.has(candidate.trim().toLowerCase())) {
      throw new Error(
        `${at} has handling ${JSON.stringify(candidate)}, which is not a value it takes. ` +
          'handling is "observe" (the default: the flow runs and the agent still gets the message) ' +
          'or "handle" (the flow claims the message: no agent turn and no chat). Omit it for "observe".',
      );
    }
  }
}

/**
 * Refuse an `inbound.routing` value that is not one of the two, by name.
 *
 * Same reasoning as `handling` above, pointing the other way. At acceptance an
 * unrecognised value reads as `conversation`, so a typo makes the build demand
 * the AgentConversation router and the author reads an error about a primitive
 * they never meant to argue with. Name the real mistake here instead.
 */
function assertTriggerRowInboundRoutingAcceptable(row: Record<string, unknown>, at: string): void {
  const declaration = isPlainObject(row.declaration) ? row.declaration : row;
  for (const candidate of new Set([readRawInboundRouting(row), readRawInboundRouting(declaration)])) {
    if (candidate === undefined || candidate === null) {
      continue;
    }
    if (!parseFlowInboundRouting(candidate)) {
      throw new Error(
        `${at} has inbound.routing ${JSON.stringify(candidate)}, which is not a value it takes. ` +
          'inbound.routing is "conversation" (the default: the flow reads what a person wrote and answers it, ' +
          'so acceptance requires an AgentConversation router) or "deterministic" (the flow decides on normalised ' +
          "fields alone -- it records, forwards, files, filters or claims the message for a machine). " +
          'Omit it for "conversation".',
      );
    }
  }
}

const CANONICAL_SCHEDULE_ROW =
  'A schedule row is { "kind": "cron", "schedule": "<minute hour day month weekday>", "timezone": "<IANA name>" }.';

/**
 * Acceptance-time check on a manifest's trigger rows. It runs only while a
 * build is being accepted (`flow_build`); rows already accepted are read by
 * the registry as they are, so a roll never turns an accepted build into a
 * refused one. A row that would register unrunnable is refused here, naming
 * the shape that runs.
 */
export function assertCompiledTriggerRowsAcceptable(rows: unknown): void {
  if (!Array.isArray(rows)) {
    return;
  }
  rows.forEach((row, index) => {
    const at = `flow_build: triggerSubscriptions[${index}]`;
    if (!isPlainObject(row)) {
      throw new Error(`${at} must be an object. ${CANONICAL_SCHEDULE_ROW}`);
    }
    assertTriggerRowHandlingAcceptable(row, at);
    assertTriggerRowInboundRoutingAcceptable(row, at);
    if (isFlowScheduleDeclaration(row)) {
      const schedule = flowScheduleFromDeclaration(row);
      if (!schedule) {
        throw new Error(`${at} is a schedule with no cron expression. ${CANONICAL_SCHEDULE_ROW}`);
      }
      try {
        new Cron(schedule.expression, schedule.timezone ? { timezone: schedule.timezone } : {});
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(
          `${at} schedule "${schedule.expression}"${schedule.timezone ? ` (${schedule.timezone})` : ""} is not a valid cron expression: ${detail}. ${CANONICAL_SCHEDULE_ROW}`,
          { cause: error },
        );
      }
      return;
    }
    if (KNOWN_COMPILED_KINDS.has(lowerString(row.kind) ?? "")) {
      return;
    }
    if (trimmedString(row.eventType)) {
      return;
    }
    const named = trimmedString(row.kind) ?? trimmedString(row.type) ?? "none";
    throw new Error(
      `${at} is not a recognised trigger row (kind/type: ${named}). ${CANONICAL_SCHEDULE_ROW} External ingress carries an eventType such as channel.message or webhook.fired, or kind webhook or poller.`,
    );
  });
}

export function flowTriggerRequiresStagedActivation(value: unknown): boolean {
  if (!isPlainObject(value)) {
    return true;
  }
  const declaration = isPlainObject(value.declaration) ? value.declaration : value;
  const type = lowerString(declaration.type) ?? lowerString(value.type) ?? "";
  if (type === "manual") {
    return false;
  }
  return !isFlowScheduleDeclaration(value);
}

export function defaultFlowTriggerRegistrationState(value: unknown): FlowTriggerRuntimeState {
  if (flowTriggerRequiresStagedActivation(value)) {
    return "disabled";
  }
  return isFlowScheduleDeclaration(value) && !flowScheduleFromDeclaration(value) ? "disabled" : "active";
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
  if (compiled.authoritative) {
    return compiled.subscriptions;
  }
  // Legacy accepted builds predate compiler-owned trigger contracts. Preserve
  // their source-derived runtime state while keeping brand-new, unbuilt
  // external declarations staged disabled.
  const legacyDefaultState = compiled.legacyFallbackAllowed ? "active" : undefined;
  const forceExternalStaging = !compiled.legacyFallbackAllowed;
  // A build that exists but no longer matches the source is a "recompile"
  // case, not a "compile" one; the diagnostic tells them apart.
  const hasAcceptedBuild = compiled.buildExists;
  const declarations = params.declarations ?? [];
  if (declarations.length > 0) {
    return declarations.map((declaration, index) =>
      subscriptionFromDeclaration({
        ...params,
        declaration,
        index,
        registeredAt,
        defaultState: legacyDefaultState,
        forceExternalStaging,
        hasAcceptedBuild,
      }),
    );
  }
  if (!triggerText) {
    return [];
  }
  return [
    subscriptionFromPlainText({
      ...params,
      triggerText,
      registeredAt,
      defaultState: legacyDefaultState,
      forceExternalStaging,
      hasAcceptedBuild,
    }),
  ];
}

function subscriptionsFromLatestAcceptedBuild(params: {
  workspaceId: string;
  flowName: string;
  flowPath: string;
  registeredAt: number;
}): {
  authoritative: boolean;
  legacyFallbackAllowed: boolean;
  buildExists: boolean;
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
      buildExists: false,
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
      buildExists: true,
      subscriptions: [],
    };
  }

  return {
    authoritative: true,
    legacyFallbackAllowed: false,
    buildExists: true,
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
  if (!params.build.artifactAvailable) {
    return [];
  }

  const currentHash = computeFlowSourceHash(params.flowPath);
  if (params.build.sourceHash && currentHash && params.build.sourceHash !== currentHash) {
    return [];
  }
  if (params.build.sourceHash && !currentHash) {
    return [];
  }

  const compileReport = isPlainObject(params.build.compileReport) ? params.build.compileReport : {};
  const rawSubscriptions = Array.isArray(compileReport.triggerSubscriptions) ? compileReport.triggerSubscriptions : [];
  if (rawSubscriptions.length === 0) {
    return [];
  }

  return rawSubscriptions
    .map((raw, index) =>
      subscriptionFromCompiledContract({
        workspaceId: params.workspaceId,
        flowName: params.flowName,
        flowPath: params.flowPath,
        contract: raw,
        index,
        registeredAt: params.registeredAt,
      }),
    )
    .filter((subscription): subscription is FlowTriggerSubscription => Boolean(subscription));
}

export function getFlowTriggerState(id: string): FlowTriggerStateRow | null {
  const row = getDb().prepare("SELECT * FROM flow_trigger_state WHERE id = ?").get(id) as
    | FlowTriggerStateRow
    | undefined;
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
    const diagnostic = triggerRowDiagnostic(subscription);
    // Registration starts a new trigger lifecycle. Preserve useful delivery
    // history and counters, but do not let an error from the previous build or
    // registration block readiness for the replacement. A row that cannot run
    // carries the reason instead.
    const registeredSubscription = diagnostic
      ? { ...subscription, lastError: diagnostic }
      : subscription.lastError
        ? { ...subscription, lastError: undefined }
        : subscription;
    const unscheduled = diagnostic === UNSCHEDULED_CRON_TRIGGER_ERROR || diagnostic === NO_BUILD_TRIGGER_ERROR;
    return setFlowTriggerState({
      subscription: registeredSubscription,
      // Activation evidence is bound to one exact accepted build. A later
      // build therefore stages every external declaration disabled, even when
      // its stable subscription id was active before. Schedules and internal
      // triggers keep the existing explicit/persisted-state behaviour, except
      // a schedule with nothing to fire on, which stays disabled and named.
      state:
        requiresActivation || unscheduled
          ? "disabled"
          : (params.state ??
            (persisted && persisted !== "unregistered"
              ? persisted
              : defaultFlowTriggerRegistrationState(registeredSubscription))),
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
  const fireCount = (current?.fireCount ?? params.subscription.fireCount ?? 0) + 1;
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
    if (subscription.state === "disabled") {
      continue;
    }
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
    : db.prepare("SELECT id FROM flow_trigger_state WHERE flowName = ?").all(params.flowName);
  const persistedIds = new Set((rows as Array<{ id: string }>).map((row) => row.id));
  for (const subscription of params.subscriptions ?? []) {
    if (subscription.flowName !== params.flowName) {
      continue;
    }
    if (params.workspaceId && subscription.workspaceId !== params.workspaceId) {
      continue;
    }
    if (persistedIds.has(subscription.id)) {
      continue;
    }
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
  hasAcceptedBuild?: boolean;
}): FlowTriggerSubscription {
  const type = inferTriggerType(params.triggerText);
  const declaration: Record<string, unknown> = {
    description: params.triggerText,
  };
  if (type === "cron") {
    declaration.scheduleText = params.triggerText;
  }
  if (type === "event") {
    declaration.eventText = params.triggerText;
  }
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
    hasAcceptedBuild: params.hasAcceptedBuild,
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
  hasAcceptedBuild?: boolean;
}): FlowTriggerSubscription {
  const raw = params.declaration.raw ?? {};
  const type =
    typeof raw.type === "string"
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
    hasAcceptedBuild: params.hasAcceptedBuild,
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
  if (!isPlainObject(params.contract)) {
    return null;
  }
  const type = normaliseCompiledSubscriptionType(params.contract);
  const declaration = compiledContractToDeclaration(params.contract);
  if (!declaration) {
    return null;
  }
  const id = compiledSubscriptionId({ ...params, declaration });
  if (isFlowScheduleDeclaration(params.contract)) {
    // A schedule row that was registered before its shape was recognised
    // carries its state under the id of the declaration it had then. Adopt
    // that row, so a roll changes what the trigger IS, never whether it is
    // on: a schedule left disabled stays disabled until someone enables it.
    adoptFlowTriggerState(
      compiledSubscriptionId({
        ...params,
        declaration: legacyCompiledContractDeclaration(params.contract),
      }),
      id,
    );
  }
  return hydrateSubscription({
    id,
    workspaceId: params.workspaceId,
    flowName: params.flowName,
    flowPath: params.flowPath,
    type,
    declaration,
    registeredAt: params.registeredAt,
  });
}

function compiledSubscriptionId(params: {
  workspaceId: string;
  flowName: string;
  flowPath: string;
  index: number;
  declaration: Record<string, unknown>;
}): string {
  return makeSubscriptionId(
    params.workspaceId,
    params.flowName,
    params.flowPath,
    `compiled:${params.index}:${JSON.stringify(params.declaration)}`,
  );
}

/** Move a state row from the id a trigger had to the id it has now, once. */
function adoptFlowTriggerState(fromId: string, toId: string): void {
  if (fromId === toId) {
    return;
  }
  const db = getDb();
  if (db.prepare("SELECT 1 FROM flow_trigger_state WHERE id = ?").get(toId)) {
    return;
  }
  db.prepare("UPDATE flow_trigger_state SET id = ? WHERE id = ?").run(toId, fromId);
}

/** The id a schedule row registered under before its shape was recognised. */
export function legacyCompiledSubscriptionId(params: {
  workspaceId: string;
  flowName: string;
  flowPath: string;
  index: number;
  contract: Record<string, unknown>;
}): string {
  return compiledSubscriptionId({
    ...params,
    declaration: legacyCompiledContractDeclaration(params.contract),
  });
}

function normaliseCompiledSubscriptionType(contract: Record<string, unknown>): string {
  if (isFlowScheduleDeclaration(contract)) {
    return "cron";
  }
  return legacyCompiledSubscriptionType(contract);
}

function legacyCompiledSubscriptionType(contract: Record<string, unknown>): string {
  const kind = lowerString(contract.kind) ?? "";
  if (kind === "cron" || kind === "webhook" || kind === "poller" || kind === "manual") {
    return kind;
  }
  return "event";
}

function compiledContractToDeclaration(contract: Record<string, unknown>): Record<string, unknown> | null {
  if (isFlowScheduleDeclaration(contract)) {
    // Every schedule shape lands on the one declaration the scheduler and the
    // UI read: `type: "cron"` with the expression under `schedule`. A row that
    // already carries the canonical keys keeps its key order, so its stable
    // subscription id is unchanged.
    const schedule = flowScheduleFromDeclaration(contract);
    return {
      ...contract,
      type: "cron",
      source: "compiled-build",
      ...(schedule ? { schedule: schedule.expression } : {}),
      ...(schedule?.timezone ? { timezone: schedule.timezone } : {}),
    };
  }
  return legacyCompiledContractDeclaration(contract);
}

/** The declaration every compiled row produced before schedule shapes were recognised. */
function legacyCompiledContractDeclaration(contract: Record<string, unknown>): Record<string, unknown> {
  const kind = typeof contract.kind === "string" ? contract.kind.trim().toLowerCase() : "event";
  const eventType = typeof contract.eventType === "string" ? contract.eventType.trim() : undefined;
  const channel = typeof contract.channel === "string" ? contract.channel.trim() : undefined;
  const provider = typeof contract.provider === "string" ? contract.provider.trim() : undefined;
  const filter = isPlainObject(contract.filter) ? { ...contract.filter } : {};

  if (eventType === "channel.message" || kind === "event") {
    if (eventType === "channel.message") {
      filter.source = "channel";
      filter.messageType = typeof filter.messageType === "string" ? filter.messageType : "text";
      if (channel) {
        filter.channel = channel;
      }
    }
    if (provider && !filter.provider) {
      filter.provider = provider;
    }
  }

  const declaration: Record<string, unknown> = {
    ...contract,
    type: legacyCompiledSubscriptionType(contract),
    source: "compiled-build",
  };
  if (Object.keys(filter).length > 0) {
    declaration.filter = filter;
  }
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
  hasAcceptedBuild?: boolean;
}): FlowTriggerSubscription {
  const state = getFlowTriggerState(params.id);
  let persistedState = normaliseState(state?.state);
  if (persistedState === "active" && params.forceExternalStaging && flowTriggerRequiresStagedActivation(params)) {
    getDb()
      .prepare("UPDATE flow_trigger_state SET state = 'disabled', updatedAt = ? WHERE id = ? AND state = 'active'")
      .run(Date.now(), params.id);
    persistedState = "disabled";
  }
  // Source-derived external subscriptions can exist before any artifact has
  // been accepted. Keep them inert by default; accepted-build registration
  // persists the deliberate staged state, and activation readiness is the
  // only path that can later make them active.
  // A schedule with nothing to fire on (a source's sentence, no accepted
  // build) is never active by default, whatever a legacy caller asked for.
  const diagnostic = state?.lastError
    ? undefined
    : triggerRowDiagnostic(params, { hasAcceptedBuild: params.hasAcceptedBuild });
  const inert = diagnostic === NO_BUILD_TRIGGER_ERROR || diagnostic === UNSCHEDULED_CRON_TRIGGER_ERROR;
  const runtimeState =
    persistedState ?? (inert ? "disabled" : params.defaultState) ?? defaultFlowTriggerRegistrationState(params);
  const registeredAt = state?.registeredAt && state.registeredAt > 0 ? state.registeredAt : params.registeredAt;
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
    fireCount: state?.fireCount ?? 0,
    lastFiredAt: state?.lastFiredAt ?? undefined,
    lastRunId: state?.lastRunId ?? undefined,
    lastError: state?.lastError ?? diagnostic,
    nextFireAt: null,
  };
}

function upsertFlowTriggerState(row: FlowTriggerStateRow): void {
  getDb()
    .prepare(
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
    )
    .run(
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
  return value === "active" || value === "draft" || value === "disabled" || value === "unregistered" ? value : null;
}

function legacyBuildMatchesCurrentFlow(
  build: Pick<FlowBuild, "artifactAvailable" | "flowPath" | "sourceHash">,
  flowPath: string,
): boolean {
  if (!build.artifactAvailable || !build.sourceHash) {
    return false;
  }
  const currentHash = computeFlowSourceHash(flowPath);
  if (!currentHash || currentHash !== build.sourceHash) {
    return false;
  }
  // `build.flowPath` is PERSISTED and `flowPath` is derived now, so the two
  // spell the config home as of the moment each was written. The canon API
  // knows they are one directory; a byte comparison refused the fallback and
  // the flow's triggers never registered.
  return isSamePath(flowPath, build.flowPath);
}

/**
 * A subscription's identity includes the flow's path, so it must not include
 * the SPELLING of that path. The path reaching this function is whatever the
 * caller derived -- a Workspace row registered before the 2026-09-02 resolver
 * flip, a path the compiler typed after it -- and on a migrated install those
 * are two names for one file. Hashing them as written gave one trigger two
 * identities: the stale-row sweep dropped the row the flow had been firing on
 * and a fresh one appeared with its state, its fire count and its deliberate
 * disabled setting reset.
 *
 * So the hash is taken over the path's real location, and the state row a
 * trigger registered under its previous spelling is adopted onto the identity
 * it has now -- once, the same way a schedule whose shape was later recognised
 * is adopted. On a host where the caller's spelling is already the real one
 * the two ids are equal and nothing is read or written.
 */
function makeSubscriptionId(workspaceId: string, flowName: string, flowPath: string, key: string): string {
  const realPath = resolvePathViaExistingAncestorSync(flowPath);
  const id = hashSubscriptionId(workspaceId, flowName, realPath, key);
  const asSpelled = hashSubscriptionId(workspaceId, flowName, flowPath, key);
  if (asSpelled !== id) {
    adoptFlowTriggerState(asSpelled, id);
  }
  // A row an older build stored under the digest of the path as it really was
  // then: the config home under whichever old name was the real directory on
  // that host. The held spelling covers `.openclaw`; this covers the rest.
  for (const legacyPath of legacyStateDirSpellings(realPath)) {
    const legacyId = rawSubscriptionId(workspaceId, flowName, legacyPath, key);
    if (legacyId !== id) {
      adoptFlowTriggerState(legacyId, id);
    }
  }
  return id;
}

/**
 * `flowPath` with each `.1p` segment spelt as each old config-home name in
 * turn. Exported for its test.
 */
export function legacyStateDirSpellings(flowPath: string): string[] {
  const segments = flowPath.split(/([\\/])/u);
  if (!segments.includes(PLAYER_ONE_STATE_DIRNAME)) {
    return [];
  }
  return LEGACY_STATE_DIRNAMES.map((legacy) =>
    segments.map((segment) => (segment === PLAYER_ONE_STATE_DIRNAME ? legacy : segment)).join(""),
  );
}

function hashSubscriptionId(workspaceId: string, flowName: string, flowPath: string, key: string): string {
  return rawSubscriptionId(workspaceId, flowName, heldIdPathSpelling(flowPath), key);
}

/** The digest itself, over the path exactly as given. */
function rawSubscriptionId(workspaceId: string, flowName: string, flowPath: string, key: string): string {
  const hash = createHash("sha256")
    .update(`${workspaceId}\u0000${flowName}\u0000${flowPath}\u0000${key}`, "utf8")
    .digest("hex")
    .slice(0, 32);
  return `flow_trigger_${hash}`;
}

/**
 * The path as the id hashes it: each `.1p` segment spelt as the old config
 * home's name, a held stored format (ruling 45, `FLOW_TRIGGER_ID_STATE_DIRNAME`).
 * Every id stored before the rename is a digest of a path under that old name
 * (the config home, or a Workspace's own state dir), and the host step moves
 * both to `.1p`. Hashed as written, every trigger would come back under a new
 * id with its state row left behind, and a schedule the operator had disabled
 * would register as new. New installs hash the same way, so an id never
 * depends on which build created the tree.
 */
function heldIdPathSpelling(flowPath: string): string {
  return flowPath
    .split(/([\\/])/u)
    .map((segment) => (segment === PLAYER_ONE_STATE_DIRNAME ? FLOW_TRIGGER_ID_STATE_DIRNAME : segment))
    .join("");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function lowerString(value: unknown): string | undefined {
  return trimmedString(value)?.toLowerCase();
}
