import { exec } from "node:child_process";
import { resolveAgentWorkspaceDir, resolveDefaultAgentId } from "../../agents/agent-scope.js";
import {
  CONFIG_ACCOUNT_AGENT_WRITE_REFUSAL,
  newlyNamedConfigAccountPaths,
} from "../../agents/auth-profiles/config-account-guard.js";
import {
  PLACEMENT_STOP_AGENT_WRITE_REFUSAL,
  changedOperatorOnlyPlacementStopPaths,
} from "../../agents/auth-profiles/placement-stop-guard.js";
import { listProfilesForProvider } from "../../agents/auth-profiles/profiles.js";
import {
  ROUTER_MOVE_NEEDS_OPERATOR,
  changedRouterAddressPaths,
} from "../../agents/auth-profiles/router-address-guard.js";
import { holdRoutersForConfig } from "../../agents/auth-profiles/router-moved.js";
import { getAuthStoreLoadError, loadAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { flushModelProviderCaches } from "../../agents/model-provider-cache.js";
import { removeProviderFromModelsJson } from "../../agents/models-config.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import { getProvider } from "../../agents/providers/store.js";
import { changesReservedEngramAgent } from "../../agents/reserved-agent-policy.js";
import { ARC_AGENT_WRITE_REFUSAL, changedOperatorOnlyArcPaths } from "../../arc-live/pretend-guard.js";
import {
  CHANNEL_EXEC_APPROVALS_LABEL,
  changedChannelExecApprovalsPaths,
  describePermissionChange,
} from "../../canon/exec-permission-modes.js";
import {
  changedOperatorOnlyOutsideRelayPaths,
  OUTSIDE_RELAY_AGENT_WRITE_REFUSAL,
  trustedRelayHooksMailConfigRefusals,
} from "../../canon/outside-relay-targets.js";
import { resolvePlayerOneStateDir } from "../../canon/paths.js";
import { isPlayerOnePlanProvider } from "../../canon/player-one-plans.js";
import { isCuratedProvider } from "../../catalog/curated-models.js";
import { listChannelPlugins } from "../../channels/plugins/index.js";
import {
  createConfigIO,
  isConfigWriteConflictError,
  loadConfig,
  parseConfigJson5,
  readConfigFileSnapshot,
  readConfigFileSnapshotForWrite,
  resolveConfigSnapshotHash,
  validateConfigObjectWithPlugins,
  writeConfigFile,
} from "../../config/config.js";
import {
  findIntroducedModelAliasClashes,
  keepOnlySetModelAliases,
  withoutFilledModelAliases,
} from "../../config/defaults.js";
import { formatConfigIssueLines } from "../../config/issue-format.js";
import { applyLegacyMigrations } from "../../config/legacy.js";
import { applyMergePatch } from "../../config/merge-patch.js";
import { redactConfigObject, redactConfigSnapshot, restoreRedactedValues } from "../../config/redact-snapshot.js";
import { buildConfigSchema, lookupConfigSchema, type ConfigSchemaResponse } from "../../config/schema.js";
import { extractDeliveryInfo } from "../../config/sessions.js";
import type { ConfigValidationIssue, PlayerOneConfig } from "../../config/types.player-one.js";
import { CRON_STORE_MOVE_REFUSAL, CRON_STORE_PATH, movesCronStore } from "../../cron/store-move-guard.js";
import {
  formatDoctorNonInteractiveHint,
  type RestartSentinelPayload,
  writeRestartSentinel,
} from "../../infra/restart-sentinel.js";
import { scheduleGatewaySigusr1Restart } from "../../infra/restart.js";
import { loadPlayerOnePlugins } from "../../plugins/loader.js";
import { PUSH_AGENT_WRITE_REFUSAL, changedOperatorOnlyPushPaths } from "../../push/config-write-guard.js";
import {
  changedOperatorOnlySignedRequestPaths,
  SIGNED_REQUESTS_AGENT_WRITE_REFUSAL,
} from "../../signed-requests/agent-write-guard.js";
import {
  changedOperatorOnlyUpdatePaths,
  notifyUpdatesConfigChanged,
  UPDATE_AGENT_WRITE_REFUSAL,
} from "../../updates/config-write-guard.js";
import { liveTranscriptionRefusals } from "../../voice/voice-models.js";
import { buildGatewayReloadPlan } from "../config-reload-plan.js";
import { diffConfigPaths } from "../config-reload.js";
import { formatControlPlaneActor, resolveControlPlaneActor, summarizeChangedPaths } from "../control-plane-audit.js";
import { CONTROL_UI_AGENT_WRITE_REFUSAL, changedOperatorOnlyControlUiPaths } from "../control-ui-agent-write-guard.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateConfigApplyParams,
  validateConfigGetParams,
  validateConfigPatchParams,
  validateConfigSchemaLookupParams,
  validateConfigSchemaLookupResult,
  validateConfigSchemaParams,
  validateConfigSetParams,
} from "../protocol/index.js";
import { restoreSwappedSettings } from "../settings-swap-notice.js";
import { isAgentConfigWriter, isDirectOperatorCaller, isOperatorCaller } from "./agent-config-writer.js";
import { resolveBaseHashParam } from "./base-hash.js";
import { describeConfigWrite, readWrittenConfigHash } from "./config-write-changes.js";
import { parseRestartRequestParams } from "./restart-request.js";
import type { GatewayClient, GatewayRequestHandlers, RespondFn } from "./types.js";
import { assertValidParams } from "./validation.js";

const MAX_CONFIG_ISSUES_IN_ERROR_MESSAGE = 3;
const CONFIG_WRITE_CONFLICT_MESSAGE = "config changed since last load; re-run config.get and retry";

async function writeConfigOrRespond(
  config: PlayerOneConfig,
  options: NonNullable<Parameters<typeof writeConfigFile>[1]>,
  respond: RespondFn,
  change: { before: PlayerOneConfig; next: PlayerOneConfig },
): Promise<boolean> {
  // A router that takes its address from the config asks the operator again before the new address is live.
  if (changedRouterAddressPaths(change.before, change.next).length > 0) {
    try {
      await holdRoutersForConfig(change);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, `The config was not written. ${why}`));
      return false;
    }
  }
  try {
    await writeConfigFile(config, options);
    return true;
  } catch (error) {
    if (!isConfigWriteConflictError(error)) {
      throw error;
    }
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, CONFIG_WRITE_CONFLICT_MESSAGE));
    return false;
  }
}

/**
 * When a config write explicitly deletes a `models.providers.<id>` key (e.g. `config.patch`
 * setting it to `null`), drop that provider's block from agent `models.json` files too unless
 * it is still backed by `providers.db`, a stored auth profile, a curated catalogue entry, or a
 * Player One plan marker (T-1208). Without this, `models-config.merge.ts` carries the removed
 * custom provider block forward in `models.json` and `models.list` keeps returning its rows.
 */
async function pruneRemovedConfigProvidersFromModelsJson(
  before: PlayerOneConfig,
  after: PlayerOneConfig,
): Promise<void> {
  const prevProviders = before.models?.providers;
  if (!prevProviders || typeof prevProviders !== "object") {
    return;
  }
  const nextKeys = new Set(Object.keys(after.models?.providers ?? {}).map((key) => key.trim().toLowerCase()));
  const removed = Object.keys(prevProviders).filter((key) => !nextKeys.has(key.trim().toLowerCase()));
  if (removed.length === 0) {
    return;
  }
  try {
    const authStore = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    if (getAuthStoreLoadError()) {
      return;
    }
    const toDrop: string[] = [];
    for (const id of removed) {
      const normalized = normalizeProviderId(id);
      const normalizedAuth = normalizeProviderIdForAuth(id);
      if (
        isCuratedProvider(id) ||
        isCuratedProvider(normalized) ||
        isCuratedProvider(normalizedAuth) ||
        isPlayerOnePlanProvider(normalizedAuth) ||
        getProvider(id) !== undefined ||
        (normalized !== id && getProvider(normalized) !== undefined) ||
        (normalizedAuth !== id && getProvider(normalizedAuth) !== undefined) ||
        listProfilesForProvider(authStore, id).length > 0
      ) {
        continue;
      }
      toDrop.push(id, normalized, normalizedAuth);
    }
    if (toDrop.length === 0) {
      return;
    }
    await removeProviderFromModelsJson({
      providerIds: toDrop,
      stateDir: resolvePlayerOneStateDir(),
    });
  } catch {
    // Best-effort models.json cleanup; never fail an already-persisted config write.
  }
}

// [g1-patch] Refuse config writes unless the caller has acknowledged loading the
// config-safety skill family. A bad config change bricks the runtime and
// recovery requires shell access. The flag forces the agent through the skill
// router so it dry-runs / picks the right config-<section> child skill first.
// UI callers (e.g. ProviderSetupScreen) acknowledge on the operator's behalf
// since the UI path is human-supervised.
export function requireSkillsAcknowledgement(params: unknown, methodName: string, respond: RespondFn): boolean {
  const ack = (params as { acknowledged_skills_loaded?: unknown }).acknowledged_skills_loaded;
  if (ack === true) {
    return true;
  }
  respond(
    false,
    undefined,
    errorShape(
      ErrorCodes.INVALID_REQUEST,
      `${methodName} refused: parameter "acknowledged_skills_loaded" must be true. ` +
        `Load the config-safety skill family first: nano-config-safety -> config-safety -> ` +
        `the relevant config-<section> child (e.g. config-models, config-gateway, ` +
        `config-channels, config-agents, config-tools, config-skills). ` +
        `Then re-call with { acknowledged_skills_loaded: true, ...rest }. ` +
        `A bad config change bricks the gateway and requires manual host-side recovery.`,
    ),
  );
  return false;
}

function requireConfigBaseHash(
  params: unknown,
  snapshot: Awaited<ReturnType<typeof readConfigFileSnapshot>>,
  respond: RespondFn,
): boolean {
  if (!snapshot.exists) {
    return true;
  }
  const snapshotHash = resolveConfigSnapshotHash(snapshot);
  if (!snapshotHash) {
    respond(
      false,
      undefined,
      errorShape(ErrorCodes.INVALID_REQUEST, "config base hash unavailable; re-run config.get and retry"),
    );
    return false;
  }
  const baseHash = resolveBaseHashParam(params);
  if (!baseHash) {
    respond(
      false,
      undefined,
      errorShape(ErrorCodes.INVALID_REQUEST, "config base hash required; re-run config.get and retry"),
    );
    return false;
  }
  if (baseHash !== snapshotHash) {
    respond(
      false,
      undefined,
      errorShape(ErrorCodes.INVALID_REQUEST, "config changed since last load; re-run config.get and retry"),
    );
    return false;
  }
  return true;
}

function requireReservedEngramUnchanged(
  currentSource: PlayerOneConfig,
  next: PlayerOneConfig,
  respond: RespondFn,
): boolean {
  if (
    !changesReservedEngramAgent({
      currentSource,
      currentRuntime: loadConfig(),
      next,
    })
  ) {
    return true;
  }
  respond(
    false,
    undefined,
    errorShape(
      ErrorCodes.INVALID_REQUEST,
      "Engram is a reserved system agent. Its agent configuration cannot be changed; configure only its Model Router rule.",
    ),
  );
  return false;
}

/**
 * Agents never change permissions (private-repo/1p/plans/exec-approvals/
 * agent-permission-modes.md, section 9), and a channel's exec-approval
 * settings turn an approval client on and say who answers it. On mai,
 * 2026-09-27, the main agent's config.patch of one crashed the Telegram
 * channel at start. An agent's write that changes any of them is refused; the
 * operator's is not.
 */
function requireAgentLeavesChannelExecApprovals(params: {
  client: GatewayClient | null | undefined;
  methodName: string;
  currentSource: PlayerOneConfig;
  next: PlayerOneConfig;
  respond: RespondFn;
}): boolean {
  if (!isAgentConfigWriter(params.client)) {
    return true;
  }
  const changed = changedChannelExecApprovalsPaths(params.currentSource, params.next);
  if (changed.length === 0) {
    return true;
  }
  params.respond(
    false,
    undefined,
    errorShape(
      ErrorCodes.INVALID_REQUEST,
      `${params.methodName} refused: ${describePermissionChange(`${CHANNEL_EXEC_APPROVALS_LABEL} (${changed.join(", ")})`)}.`,
    ),
  );
  return false;
}

/**
 * `trustedRelayHooks` may never name `mapping:gmail` or any hook mapping that
 * carries email (or cannot be verified not to carry email, T-1211). Enforced
 * for every caller (operator and agent) at write time so existing installs
 * still load cleanly while no writer can store or retarget a mail hook.
 */
function requireNoMailTrustedRelayHooks(params: {
  methodName: string;
  currentSource: PlayerOneConfig;
  next: PlayerOneConfig;
  respond: RespondFn;
}): boolean {
  const refusals = trustedRelayHooksMailConfigRefusals(params.currentSource, params.next);
  if (refusals.length === 0) {
    return true;
  }
  params.respond(
    false,
    undefined,
    errorShape(ErrorCodes.INVALID_REQUEST, `${params.methodName} refused: ${refusals.join("; ")}`),
  );
  return false;
}

/**
 * Signed-request destinations, and the MCP servers bound to them, are the
 * operator's (`signed-requests/agent-write-guard.ts`), and so is the `arc`
 * section that names the pretend projects (`arc-live/pretend-guard.ts`), and
 * the two keys that decide which code the operator's browser runs
 * (`gateway/control-ui-agent-write-guard.ts`), and where phone notifications
 * go and what they may say (`push/config-write-guard.ts`), and how full a paid
 * account may get before it takes no new session
 * (`agents/auth-profiles/placement-stop-guard.ts`), and the account a
 * model setting names (`agents/auth-profiles/config-account-guard.ts`). An agent's write
 * that changes any of them is refused; the operator's is not.
 */
function requireAgentLeavesOperatorOnlyConfig(params: {
  client: GatewayClient | null | undefined;
  methodName: string;
  currentSource: PlayerOneConfig;
  next: PlayerOneConfig;
  respond: RespondFn;
}): boolean {
  if (!isAgentConfigWriter(params.client)) {
    return true;
  }
  const signed = changedOperatorOnlySignedRequestPaths(params.currentSource, params.next);
  const arc = changedOperatorOnlyArcPaths(params.currentSource, params.next);
  const controlUi = changedOperatorOnlyControlUiPaths(params.currentSource, params.next);
  const push = changedOperatorOnlyPushPaths(params.currentSource, params.next);
  const outsideRelay = changedOperatorOnlyOutsideRelayPaths(params.currentSource, params.next);
  const placementStop = changedOperatorOnlyPlacementStopPaths(params.currentSource, params.next);
  const namedAccount = newlyNamedConfigAccountPaths(params.currentSource, params.next);
  if (
    signed.length === 0 &&
    arc.length === 0 &&
    controlUi.length === 0 &&
    push.length === 0 &&
    outsideRelay.length === 0 &&
    placementStop.length === 0 &&
    namedAccount.length === 0
  ) {
    return true;
  }
  const refusal =
    signed.length > 0
      ? SIGNED_REQUESTS_AGENT_WRITE_REFUSAL
      : arc.length > 0
        ? ARC_AGENT_WRITE_REFUSAL
        : controlUi.length > 0
          ? CONTROL_UI_AGENT_WRITE_REFUSAL
          : push.length > 0
            ? PUSH_AGENT_WRITE_REFUSAL
            : outsideRelay.length > 0
              ? OUTSIDE_RELAY_AGENT_WRITE_REFUSAL
              : placementStop.length > 0
                ? PLACEMENT_STOP_AGENT_WRITE_REFUSAL
                : CONFIG_ACCOUNT_AGENT_WRITE_REFUSAL;
  params.respond(
    false,
    undefined,
    errorShape(
      ErrorCodes.INVALID_REQUEST,
      `${params.methodName} refused: ${refusal} (${[...signed, ...arc, ...controlUi, ...push, ...outsideRelay, ...placementStop, ...namedAccount].join(", ")}).`,
    ),
  );
  return false;
}

/**
 * Where the scheduler keeps its jobs is the operator's (`cron/store-move-guard.ts`):
 * a store moved onto a file an agent wrote would load jobs it stamped as the
 * operator's. Only the operator's own connection moves it, as only it stamps a job.
 */
function requireOperatorMovesCronStore(params: {
  client: GatewayClient | null | undefined;
  methodName: string;
  currentSource: PlayerOneConfig;
  next: PlayerOneConfig;
  respond: RespondFn;
}): boolean {
  if (isOperatorCaller(params.client) || !movesCronStore(params.currentSource, params.next)) {
    return true;
  }
  params.respond(
    false,
    undefined,
    errorShape(
      ErrorCodes.INVALID_REQUEST,
      `${params.methodName} refused: ${CRON_STORE_MOVE_REFUSAL} (${CRON_STORE_PATH}).`,
    ),
  );
  return false;
}

/** Update preferences (`update.*`) are the owner's alone to choose (`updates/config-write-guard.ts`). */
function requireOperatorChangesUpdatePolicy(params: {
  client: GatewayClient | null | undefined;
  methodName: string;
  currentSource: PlayerOneConfig;
  next: PlayerOneConfig;
  respond: RespondFn;
}): boolean {
  if (isDirectOperatorCaller(params.client)) {
    return true;
  }
  const changed = changedOperatorOnlyUpdatePaths(params.currentSource, params.next);
  if (changed.length === 0) {
    return true;
  }
  params.respond(
    false,
    undefined,
    errorShape(
      ErrorCodes.INVALID_REQUEST,
      `${params.methodName} refused: ${UPDATE_AGENT_WRITE_REFUSAL} (${changed.join(", ")}).`,
    ),
  );
  return false;
}

/** Where a connected router's calls go is the operator's (`agents/auth-profiles/router-address-guard.ts`). */
function requireOperatorMovesRouter(params: {
  client: GatewayClient | null | undefined;
  methodName: string;
  currentSource: PlayerOneConfig;
  next: PlayerOneConfig;
  respond: RespondFn;
}): boolean {
  if (isOperatorCaller(params.client)) {
    return true;
  }
  const changed = changedRouterAddressPaths(params.currentSource, params.next);
  if (changed.length === 0) {
    return true;
  }
  params.respond(
    false,
    undefined,
    errorShape(
      ErrorCodes.INVALID_REQUEST,
      `${params.methodName} refused: ${ROUTER_MOVE_NEEDS_OPERATOR} (${changed.join(", ")}).`,
    ),
  );
  return false;
}

/**
 * A live call can only listen with a model that streams, so a write that picks
 * another for `agents.defaults.voiceModels.realtimeTranscription` is refused.
 * The check runs at write time, never in the schema: a catalogue change must
 * never fail a config load.
 */
function requireStreamingLiveTranscription(
  currentSource: PlayerOneConfig,
  next: PlayerOneConfig,
  respond: RespondFn,
): boolean {
  const refusals = liveTranscriptionRefusals(currentSource, next);
  if (refusals.length === 0) {
    return true;
  }
  respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, refusals.join("; ")));
  return false;
}

/** Refuses a write that gives one alias to a second model (the writer refuses it too; this says why). */
function requireNoNewModelAliasClash(
  snapshot: Awaited<ReturnType<typeof readConfigFileSnapshot>>,
  next: PlayerOneConfig,
  respond: RespondFn,
): boolean {
  // Only aliases someone set count: one the catalogue filled in on load gives
  // way to a set one (the filler skips a claimed alias), so it is no clash.
  const previous = withoutFilledModelAliases(snapshot.config, snapshot.config, snapshot.resolved);
  const clash = findIntroducedModelAliasClashes({ previous, next })[0];
  if (!clash) {
    return true;
  }
  respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `${clash.path}: ${clash.message}`));
  return false;
}

function parseRawConfigOrRespond(params: unknown, requestName: string, respond: RespondFn): string | null {
  const rawValue = (params as { raw?: unknown }).raw;
  if (typeof rawValue !== "string") {
    respond(
      false,
      undefined,
      errorShape(ErrorCodes.INVALID_REQUEST, `invalid ${requestName} params: raw (string) required`),
    );
    return null;
  }
  return rawValue;
}

function sanitizeLookupPathForLog(path: string): string {
  const sanitized = Array.from(path, (char) => {
    const code = char.charCodeAt(0);
    return code < 0x20 || code === 0x7f ? "?" : char;
  }).join("");
  return sanitized.length > 120 ? `${sanitized.slice(0, 117)}...` : sanitized;
}

function parseValidateConfigFromRawOrRespond(
  params: unknown,
  requestName: string,
  snapshot: Awaited<ReturnType<typeof readConfigFileSnapshot>>,
  respond: RespondFn,
): { config: PlayerOneConfig; forWrite: PlayerOneConfig; schema: ConfigSchemaResponse } | null {
  const rawValue = parseRawConfigOrRespond(params, requestName, respond);
  if (!rawValue) {
    return null;
  }
  const parsedRes = parseConfigJson5(rawValue);
  if (!parsedRes.ok) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, parsedRes.error));
    return null;
  }
  const schema = loadSchemaWithPlugins();
  const restored = restoreRedactedValues(parsedRes.parsed, snapshot.config, schema.uiHints);
  if (!restored.ok) {
    respond(
      false,
      undefined,
      errorShape(ErrorCodes.INVALID_REQUEST, restored.humanReadableMessage ?? "invalid config"),
    );
    return null;
  }
  // Aliases the catalogue filled in (a round-tripped config.get carries them)
  // are dropped before validation re-fills them, so the filler sees which
  // aliases were set; only those are saved.
  const unfilled = withoutFilledModelAliases(restored.result as PlayerOneConfig, snapshot.config, snapshot.resolved);
  const validated = validateConfigObjectWithPlugins(unfilled);
  if (!validated.ok) {
    respond(
      false,
      undefined,
      errorShape(ErrorCodes.INVALID_REQUEST, summarizeConfigValidationIssues(validated.issues), {
        details: { issues: validated.issues },
      }),
    );
    return null;
  }
  return { config: validated.config, forWrite: keepOnlySetModelAliases(validated.config, unfilled), schema };
}

function summarizeConfigValidationIssues(issues: ReadonlyArray<ConfigValidationIssue>): string {
  const trimmed = issues.slice(0, MAX_CONFIG_ISSUES_IN_ERROR_MESSAGE);
  const lines = formatConfigIssueLines(trimmed, "", { normalizeRoot: true })
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    return "invalid config";
  }
  const hiddenCount = Math.max(0, issues.length - lines.length);
  return `invalid config: ${lines.join("; ")}${
    hiddenCount > 0 ? ` (+${hiddenCount} more issue${hiddenCount === 1 ? "" : "s"})` : ""
  }`;
}

function resolveConfigRestartRequest(params: unknown): {
  sessionKey: string | undefined;
  note: string | undefined;
  restartDelayMs: number | undefined;
  deliveryContext: ReturnType<typeof extractDeliveryInfo>["deliveryContext"];
  threadId: ReturnType<typeof extractDeliveryInfo>["threadId"];
} {
  const { sessionKey, note, restartDelayMs } = parseRestartRequestParams(params);

  // Extract deliveryContext + threadId for routing after restart
  // Supports both :thread: (most channels) and :topic: (Telegram)
  const { deliveryContext, threadId } = extractDeliveryInfo(sessionKey);

  return {
    sessionKey,
    note,
    restartDelayMs,
    deliveryContext,
    threadId,
  };
}

function buildConfigRestartSentinelPayload(params: {
  kind: RestartSentinelPayload["kind"];
  mode: string;
  sessionKey: string | undefined;
  deliveryContext: ReturnType<typeof extractDeliveryInfo>["deliveryContext"];
  threadId: ReturnType<typeof extractDeliveryInfo>["threadId"];
  note: string | undefined;
}): RestartSentinelPayload {
  const configPath = createConfigIO().configPath;
  return {
    kind: params.kind,
    status: "ok",
    ts: Date.now(),
    sessionKey: params.sessionKey,
    deliveryContext: params.deliveryContext,
    threadId: params.threadId,
    message: params.note ?? null,
    doctorHint: formatDoctorNonInteractiveHint(),
    stats: {
      mode: params.mode,
      root: configPath,
    },
  };
}

async function tryWriteRestartSentinelPayload(payload: RestartSentinelPayload): Promise<string | null> {
  try {
    return await writeRestartSentinel(payload);
  } catch {
    return null;
  }
}

function loadSchemaWithPlugins(): ConfigSchemaResponse {
  const cfg = loadConfig();
  const workspaceDir = resolveAgentWorkspaceDir(cfg, resolveDefaultAgentId(cfg));
  const pluginRegistry = loadPlayerOnePlugins({
    config: cfg,
    cache: true,
    workspaceDir,
    runtimeOptions: {
      allowGatewaySubagentBinding: true,
    },
    logger: {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    },
  });
  // Note: We can't easily cache this, as there are no callback that can invalidate
  // our cache. However, both loadConfig() and loadPlayerOnePlugins() already cache
  // their results, and buildConfigSchema() is just a cheap transformation.
  return buildConfigSchema({
    plugins: pluginRegistry.plugins.map((plugin) => ({
      id: plugin.id,
      name: plugin.name,
      description: plugin.description,
      configUiHints: plugin.configUiHints,
      configSchema: plugin.configJsonSchema,
    })),
    channels: listChannelPlugins().map((entry) => ({
      id: entry.id,
      label: entry.meta.label,
      description: entry.meta.blurb,
      configSchema: entry.configSchema?.schema,
      configUiHints: entry.configSchema?.uiHints,
    })),
  });
}

export const configHandlers: GatewayRequestHandlers = {
  "config.get": async ({ params, respond }) => {
    if (!assertValidParams(params, validateConfigGetParams, "config.get", respond)) {
      return;
    }
    const snapshot = await readConfigFileSnapshot();
    const schema = loadSchemaWithPlugins();
    respond(true, redactConfigSnapshot(snapshot, schema.uiHints), undefined);
  },
  "config.schema": ({ params, respond }) => {
    if (!assertValidParams(params, validateConfigSchemaParams, "config.schema", respond)) {
      return;
    }
    respond(true, loadSchemaWithPlugins(), undefined);
  },
  "config.schema.lookup": ({ params, respond, context }) => {
    if (!assertValidParams(params, validateConfigSchemaLookupParams, "config.schema.lookup", respond)) {
      return;
    }
    const path = (params as { path: string }).path;
    const schema = loadSchemaWithPlugins();
    const result = lookupConfigSchema(schema, path);
    if (!result) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "config schema path not found"));
      return;
    }
    if (!validateConfigSchemaLookupResult(result)) {
      const errors = validateConfigSchemaLookupResult.errors ?? [];
      context.logGateway.warn(
        `config.schema.lookup produced invalid payload for ${sanitizeLookupPathForLog(path)}: ${formatValidationErrors(errors)}`,
      );
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, "config.schema.lookup returned invalid payload", {
          details: { errors },
        }),
      );
      return;
    }
    respond(true, result, undefined);
  },
  "config.set": async ({ params, respond, client }) => {
    if (!assertValidParams(params, validateConfigSetParams, "config.set", respond)) {
      return;
    }
    if (!requireSkillsAcknowledgement(params, "config.set", respond)) {
      return;
    }
    const { snapshot, writeOptions } = await readConfigFileSnapshotForWrite({ writerLabel: "gateway/config.set" });
    if (!requireConfigBaseHash(params, snapshot, respond)) {
      return;
    }
    const parsed = parseValidateConfigFromRawOrRespond(params, "config.set", snapshot, respond);
    if (!parsed) {
      return;
    }
    if (!requireReservedEngramUnchanged(snapshot.config, parsed.config, respond)) {
      return;
    }
    if (
      !requireAgentLeavesChannelExecApprovals({
        client,
        methodName: "config.set",
        currentSource: snapshot.config,
        next: parsed.config,
        respond,
      })
    ) {
      return;
    }
    if (
      !requireNoMailTrustedRelayHooks({
        methodName: "config.set",
        currentSource: snapshot.config,
        next: parsed.config,
        respond,
      })
    ) {
      return;
    }
    if (
      !requireAgentLeavesOperatorOnlyConfig({
        client,
        methodName: "config.set",
        currentSource: snapshot.config,
        next: parsed.config,
        respond,
      })
    ) {
      return;
    }
    if (
      !requireOperatorMovesCronStore({
        client,
        methodName: "config.set",
        currentSource: snapshot.config,
        next: parsed.config,
        respond,
      }) ||
      !requireOperatorMovesRouter({
        client,
        methodName: "config.set",
        currentSource: snapshot.config,
        next: parsed.config,
        respond,
      }) ||
      !requireOperatorChangesUpdatePolicy({
        client,
        methodName: "config.set",
        currentSource: snapshot.config,
        next: parsed.config,
        respond,
      })
    ) {
      return;
    }
    if (!requireStreamingLiveTranscription(snapshot.config, parsed.config, respond)) {
      return;
    }
    if (!requireNoNewModelAliasClash(snapshot, parsed.forWrite, respond)) {
      return;
    }
    if (
      !(await writeConfigOrRespond(parsed.forWrite, writeOptions, respond, {
        before: snapshot.config,
        next: parsed.config,
      }))
    ) {
      return;
    }
    if (changedOperatorOnlyUpdatePaths(snapshot.config, parsed.config).length > 0) {
      notifyUpdatesConfigChanged();
    }
    await pruneRemovedConfigProvidersFromModelsJson(snapshot.config, parsed.config);
    respond(
      true,
      {
        ok: true,
        path: createConfigIO().configPath,
        config: redactConfigObject(parsed.config, parsed.schema.uiHints),
      },
      undefined,
    );
  },
  "config.patch": async ({ params, respond, client, context }) => {
    if (!assertValidParams(params, validateConfigPatchParams, "config.patch", respond)) {
      return;
    }
    if (!requireSkillsAcknowledgement(params, "config.patch", respond)) {
      return;
    }
    const { snapshot, writeOptions } = await readConfigFileSnapshotForWrite({ writerLabel: "gateway/config.patch" });
    if (!requireConfigBaseHash(params, snapshot, respond)) {
      return;
    }
    if (!snapshot.valid) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "invalid config; fix before patching"));
      return;
    }
    const rawValue = (params as { raw?: unknown }).raw;
    if (typeof rawValue !== "string") {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "invalid config.patch params: raw (string) required"),
      );
      return;
    }
    const parsedRes = parseConfigJson5(rawValue);
    if (!parsedRes.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, parsedRes.error));
      return;
    }
    if (!parsedRes.parsed || typeof parsedRes.parsed !== "object" || Array.isArray(parsedRes.parsed)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "config.patch raw must be an object"));
      return;
    }
    const merged = applyMergePatch(snapshot.config, parsedRes.parsed, {
      mergeObjectArraysById: true,
    });
    const schemaPatch = loadSchemaWithPlugins();
    const restoredMerge = restoreRedactedValues(merged, snapshot.config, schemaPatch.uiHints);
    if (!restoredMerge.ok) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, restoredMerge.humanReadableMessage ?? "invalid config"),
      );
      return;
    }
    const migrated = applyLegacyMigrations(restoredMerge.result);
    // See parseValidateConfigFromRawOrRespond: the merge base carries the
    // aliases the catalogue filled in, and only aliases someone set are saved.
    const resolved = withoutFilledModelAliases(
      (migrated.next ?? restoredMerge.result) as PlayerOneConfig,
      snapshot.config,
      snapshot.resolved,
      parsedRes.parsed,
    );
    const validated = validateConfigObjectWithPlugins(resolved);
    if (!validated.ok) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, summarizeConfigValidationIssues(validated.issues), {
          details: { issues: validated.issues },
        }),
      );
      return;
    }
    if (!requireReservedEngramUnchanged(snapshot.config, validated.config, respond)) {
      return;
    }
    if (
      !requireAgentLeavesChannelExecApprovals({
        client,
        methodName: "config.patch",
        currentSource: snapshot.config,
        next: validated.config,
        respond,
      })
    ) {
      return;
    }
    if (
      !requireNoMailTrustedRelayHooks({
        methodName: "config.patch",
        currentSource: snapshot.config,
        next: validated.config,
        respond,
      })
    ) {
      return;
    }
    if (
      !requireAgentLeavesOperatorOnlyConfig({
        client,
        methodName: "config.patch",
        currentSource: snapshot.config,
        next: validated.config,
        respond,
      })
    ) {
      return;
    }
    if (
      !requireOperatorMovesCronStore({
        client,
        methodName: "config.patch",
        currentSource: snapshot.config,
        next: validated.config,
        respond,
      }) ||
      !requireOperatorMovesRouter({
        client,
        methodName: "config.patch",
        currentSource: snapshot.config,
        next: validated.config,
        respond,
      }) ||
      !requireOperatorChangesUpdatePolicy({
        client,
        methodName: "config.patch",
        currentSource: snapshot.config,
        next: validated.config,
        respond,
      })
    ) {
      return;
    }
    if (!requireStreamingLiveTranscription(snapshot.config, validated.config, respond)) {
      return;
    }
    const forWrite = keepOnlySetModelAliases(validated.config, resolved);
    if (!requireNoNewModelAliasClash(snapshot, forWrite, respond)) {
      return;
    }
    const changedPaths = diffConfigPaths(snapshot.config, validated.config);
    const actor = resolveControlPlaneActor(client);
    const reloadPlan = buildGatewayReloadPlan(changedPaths);

    // No-op patch: the merged config is identical to what's on disk (e.g. the UI
    // re-applied an already-applied edit because its Apply button stayed dirty).
    // Acknowledge without writing or restarting. Without this, an empty patch
    // falls through to the SIGUSR1 restart below -- which is exactly the
    // "deleting a model restarts the runtime" report (the delete persisted on the
    // prior patch; the trailing no-op patch caused the restart).
    if (changedPaths.length === 0) {
      context?.logGateway?.info(
        `config.patch write ${formatControlPlaneActor(actor)} changedPaths=<none> (no-op, no restart)`,
      );
      respond(
        true,
        {
          ok: true,
          path: createConfigIO().configPath,
          config: redactConfigObject(validated.config, schemaPatch.uiHints),
          changes: [],
          changeCount: 0,
          truncated: false,
          hash: resolveConfigSnapshotHash(snapshot),
          restart: { scheduled: false, noop: true },
          sentinel: null,
        },
        undefined,
      );
      return;
    }

    // Honour the reload plan: a change that the config-reload watcher classifies
    // as hot (models / providers / auth / etc.) does NOT need a runtime restart.
    // The watcher hot-applies it on the write below; we additionally flush the
    // model/provider caches in-process so it takes effect immediately. This
    // stops routine edits (e.g. removing a provider) from re-execing the
    // runtime. Only fall through to the SIGUSR1 restart when the plan demands it.
    if (changedPaths.length > 0 && !reloadPlan.restartGateway) {
      context?.logGateway?.info(
        `config.patch write ${formatControlPlaneActor(actor)} changedPaths=${summarizeChangedPaths(changedPaths)} hot=true (no restart)`,
      );
      if (
        !(await writeConfigOrRespond(forWrite, writeOptions, respond, {
          before: snapshot.config,
          next: validated.config,
        }))
      ) {
        return;
      }
      await pruneRemovedConfigProvidersFromModelsJson(snapshot.config, validated.config);
      if (changedOperatorOnlyUpdatePaths(snapshot.config, validated.config).length > 0) {
        notifyUpdatesConfigChanged();
      }
      flushModelProviderCaches();
      const hotHash = await readWrittenConfigHash();
      // Tell connected UIs to refetch model/provider state. A restart used to
      // do this implicitly via reconnect; a hot change has no reconnect, so we
      // must broadcast or the picker/provider lists go stale until a page reload.
      context?.broadcast?.("config.changed", { changedPaths, hot: true });
      respond(
        true,
        {
          ok: true,
          path: createConfigIO().configPath,
          config: redactConfigObject(validated.config, schemaPatch.uiHints),
          ...describeConfigWrite({
            before: snapshot.config,
            after: validated.config,
            changedPaths,
            uiHints: schemaPatch.uiHints,
          }),
          hash: hotHash,
          restart: { scheduled: false, hot: true, reasons: reloadPlan.hotReasons },
          sentinel: null,
        },
        undefined,
      );
      return;
    }

    context?.logGateway?.info(
      `config.patch write ${formatControlPlaneActor(actor)} changedPaths=${summarizeChangedPaths(changedPaths)} restartReason=config.patch`,
    );
    if (
      !(await writeConfigOrRespond(forWrite, writeOptions, respond, {
        before: snapshot.config,
        next: validated.config,
      }))
    ) {
      return;
    }
    await pruneRemovedConfigProvidersFromModelsJson(snapshot.config, validated.config);
    if (changedOperatorOnlyUpdatePaths(snapshot.config, validated.config).length > 0) {
      notifyUpdatesConfigChanged();
    }

    const patchHash = await readWrittenConfigHash();
    const { sessionKey, note, restartDelayMs, deliveryContext, threadId } = resolveConfigRestartRequest(params);
    const payload = buildConfigRestartSentinelPayload({
      kind: "config-patch",
      mode: "config.patch",
      sessionKey,
      deliveryContext,
      threadId,
      note,
    });
    const sentinelPath = await tryWriteRestartSentinelPayload(payload);
    const restart = scheduleGatewaySigusr1Restart({
      delayMs: restartDelayMs,
      reason: "config.patch",
      audit: {
        actor: actor.actor,
        deviceId: actor.deviceId,
        clientIp: actor.clientIp,
        changedPaths,
      },
    });
    if (restart.coalesced) {
      context?.logGateway?.warn(
        `config.patch restart coalesced ${formatControlPlaneActor(actor)} delayMs=${restart.delayMs}`,
      );
    }
    respond(
      true,
      {
        ok: true,
        path: createConfigIO().configPath,
        config: redactConfigObject(validated.config, schemaPatch.uiHints),
        ...describeConfigWrite({
          before: snapshot.config,
          after: validated.config,
          changedPaths,
          uiHints: schemaPatch.uiHints,
        }),
        hash: patchHash,
        restart,
        sentinel: {
          path: sentinelPath,
          payload,
        },
      },
      undefined,
    );
  },
  "config.apply": async ({ params, respond, client, context }) => {
    if (!assertValidParams(params, validateConfigApplyParams, "config.apply", respond)) {
      return;
    }
    if (!requireSkillsAcknowledgement(params, "config.apply", respond)) {
      return;
    }
    const { snapshot, writeOptions } = await readConfigFileSnapshotForWrite({ writerLabel: "gateway/config.apply" });
    if (!requireConfigBaseHash(params, snapshot, respond)) {
      return;
    }
    const parsed = parseValidateConfigFromRawOrRespond(params, "config.apply", snapshot, respond);
    if (!parsed) {
      return;
    }
    if (!requireReservedEngramUnchanged(snapshot.config, parsed.config, respond)) {
      return;
    }
    if (
      !requireAgentLeavesChannelExecApprovals({
        client,
        methodName: "config.apply",
        currentSource: snapshot.config,
        next: parsed.config,
        respond,
      })
    ) {
      return;
    }
    if (
      !requireNoMailTrustedRelayHooks({
        methodName: "config.apply",
        currentSource: snapshot.config,
        next: parsed.config,
        respond,
      })
    ) {
      return;
    }
    if (
      !requireAgentLeavesOperatorOnlyConfig({
        client,
        methodName: "config.apply",
        currentSource: snapshot.config,
        next: parsed.config,
        respond,
      })
    ) {
      return;
    }
    if (
      !requireOperatorMovesCronStore({
        client,
        methodName: "config.apply",
        currentSource: snapshot.config,
        next: parsed.config,
        respond,
      }) ||
      !requireOperatorMovesRouter({
        client,
        methodName: "config.apply",
        currentSource: snapshot.config,
        next: parsed.config,
        respond,
      }) ||
      !requireOperatorChangesUpdatePolicy({
        client,
        methodName: "config.apply",
        currentSource: snapshot.config,
        next: parsed.config,
        respond,
      })
    ) {
      return;
    }
    if (!requireStreamingLiveTranscription(snapshot.config, parsed.config, respond)) {
      return;
    }
    if (!requireNoNewModelAliasClash(snapshot, parsed.forWrite, respond)) {
      return;
    }
    const changedPaths = diffConfigPaths(snapshot.config, parsed.config);
    const actor = resolveControlPlaneActor(client);
    context?.logGateway?.info(
      `config.apply write ${formatControlPlaneActor(actor)} changedPaths=${summarizeChangedPaths(changedPaths)} restartReason=config.apply`,
    );
    if (
      !(await writeConfigOrRespond(parsed.forWrite, writeOptions, respond, {
        before: snapshot.config,
        next: parsed.config,
      }))
    ) {
      return;
    }
    await pruneRemovedConfigProvidersFromModelsJson(snapshot.config, parsed.config);
    if (changedOperatorOnlyUpdatePaths(snapshot.config, parsed.config).length > 0) {
      notifyUpdatesConfigChanged();
    }

    const applyHash = await readWrittenConfigHash();
    const { sessionKey, note, restartDelayMs, deliveryContext, threadId } = resolveConfigRestartRequest(params);
    const payload = buildConfigRestartSentinelPayload({
      kind: "config-apply",
      mode: "config.apply",
      sessionKey,
      deliveryContext,
      threadId,
      note,
    });
    const sentinelPath = await tryWriteRestartSentinelPayload(payload);
    const restart = scheduleGatewaySigusr1Restart({
      delayMs: restartDelayMs,
      reason: "config.apply",
      audit: {
        actor: actor.actor,
        deviceId: actor.deviceId,
        clientIp: actor.clientIp,
        changedPaths,
      },
    });
    if (restart.coalesced) {
      context?.logGateway?.warn(
        `config.apply restart coalesced ${formatControlPlaneActor(actor)} delayMs=${restart.delayMs}`,
      );
    }
    respond(
      true,
      {
        ok: true,
        path: createConfigIO().configPath,
        config: redactConfigObject(parsed.config, parsed.schema.uiHints),
        ...describeConfigWrite({
          before: snapshot.config,
          after: parsed.config,
          changedPaths,
          uiHints: parsed.schema.uiHints,
        }),
        hash: applyHash,
        restart,
        sentinel: {
          path: sentinelPath,
          payload,
        },
      },
      undefined,
    );
  },
  // The bell's "Restore my settings" button (settings-swap-notice.ts). Not a
  // general write: it restores the one kept original the open notice names, and
  // only for the operator, never an agent's tool call.
  "config.restoreSwappedSettings": async ({ params, respond, client }) => {
    if (isAgentConfigWriter(client)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "config.restoreSwappedSettings is for the operator's Restore button only",
        ),
      );
      return;
    }
    const requestId = (params as { requestId?: unknown } | null | undefined)?.requestId;
    if (typeof requestId !== "string" || !requestId.trim() || requestId.length > 128) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "config.restoreSwappedSettings needs a requestId"),
      );
      return;
    }
    respond(true, await restoreSwappedSettings({ requestId: requestId.trim() }), undefined);
  },
  "config.openFile": ({ params, respond }) => {
    if (!assertValidParams(params, validateConfigGetParams, "config.openFile", respond)) {
      return;
    }
    const configPath = createConfigIO().configPath;
    const platform = process.platform;
    const cmd = platform === "darwin" ? "open" : platform === "win32" ? "start" : "xdg-open";
    exec(`${cmd} ${JSON.stringify(configPath)}`, (err) => {
      if (err) {
        respond(true, { ok: false, path: configPath, error: err.message }, undefined);
        return;
      }
      respond(true, { ok: true, path: configPath }, undefined);
    });
  },
};
