import { randomUUID } from "node:crypto";
import type { AbortReason } from "../agents/abort-reason.js";
import { normalizeModelRef, parseModelRef } from "../agents/model-selection.js";
import { isKnownRole } from "../agents/routing/roles.js";
import { spawnSubagentDirect } from "../agents/subagent-spawn.js";
import { createAgentChatRuntime } from "../agents/team-chat/runtime.js";
import type { OperatorDeviceTurn } from "../agents/tools/policy/operator-devices.js";
import { noticeTurnForSession, reportTurnFor } from "../agents/turn-origin.js";
import { primeConfiguredBindingRegistry } from "../channels/plugins/binding-registry.js";
import type { loadConfig } from "../config/config.js";
import { flowRunHeldTurn } from "../flowdown/builds/maker-origin.js";
import { resolveGatewayStartupPluginIds } from "../plugins/channel-plugin-ids.js";
import { normalizePluginsConfig } from "../plugins/config-state.js";
import { loadPlayerOnePlugins } from "../plugins/loader.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { setGatewaySubagentRuntime } from "../plugins/runtime/index.js";
import { LOADED_PLUGIN_ORIGIN } from "../plugins/runtime/plugin-session-input-origin.js";
import type { PluginRuntime, SubagentRunParams, SubagentRunResult } from "../plugins/runtime/types.js";
import type { VerifiedInboundFileReadGrant } from "../sessions/inbound-read-grants.js";
import { type InputProvenance, readFlowInputSource } from "../sessions/input-provenance.js";
import { narrowStatedOrigin, turnProvenanceStamp } from "../sessions/message-origin.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { voiceRequestHeldTurn } from "../voice/voice-request-held-turn.js";
import { toSubagentWaitResult } from "./agent-wait-result.js";
import type { ApiKeyCaller } from "./api-key-caller.js";
import { abortChatRunById } from "./chat-abort.js";
import { ADMIN_SCOPE, APPROVALS_SCOPE, WRITE_SCOPE } from "./method-scopes.js";
import { filePluginRunSessionInCallerProject } from "./plugin-run-project.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "./protocol/client-info.js";
import type { ErrorShape } from "./protocol/index.js";
import { PROTOCOL_VERSION } from "./protocol/index.js";
import { resolveGatewayErrorShape } from "./protocol/schema/error-codes.js";
import { handleGatewayRequest } from "./server-methods.js";
import type {
  GatewayRequestContext,
  GatewayRequestHandler,
  GatewayRequestHandlers,
  GatewayRequestOptions,
} from "./server-methods/types.js";
import { loadSessionGroup } from "./session-utils.js";

// ── Fallback runtime context for non-WS paths (Telegram, WhatsApp, etc.) ──
// The WS path sets a per-request scope via AsyncLocalStorage, but channel
// adapters (Telegram polling, etc.) invoke the agent directly without going
// through handleGatewayRequest. We store the runtime context at startup so
// dispatchGatewayMethod can use it as a fallback.

const FALLBACK_GATEWAY_CONTEXT_STATE_KEY: unique symbol = Symbol.for("player-one.fallbackGatewayContextState");

type FallbackGatewayContextState = {
  context: GatewayRequestContext | undefined;
  resolveContext: (() => GatewayRequestContext | undefined) | undefined;
};

const fallbackGatewayContextState = resolveGlobalSingleton<FallbackGatewayContextState>(
  FALLBACK_GATEWAY_CONTEXT_STATE_KEY,
  () => ({ context: undefined, resolveContext: undefined }),
);

export function setFallbackGatewayContext(ctx: GatewayRequestContext): void {
  fallbackGatewayContextState.context = ctx;
  fallbackGatewayContextState.resolveContext = undefined;
}

export function setFallbackGatewayContextResolver(resolveContext: () => GatewayRequestContext | undefined): void {
  fallbackGatewayContextState.resolveContext = resolveContext;
}

function getFallbackGatewayContext(): GatewayRequestContext | undefined {
  const resolved = fallbackGatewayContextState.resolveContext?.();
  return resolved ?? fallbackGatewayContextState.context;
}

/**
 * Stop one agent run this runtime dispatched, by its run id, from code that is
 * not the request that started it: a live call's end stops the call's prime
 * turn (#903). It finds the run in the context a dispatch uses (the ambient
 * request scope, else the fallback) and aborts it as `chat.abort` does, minus
 * the stop notice in the transcript: nothing the operator sent is stopped. The
 * run id is the caller's own, from its dispatch, so the run's own chat is used
 * rather than the caller's spelling of it. False when there is no such run.
 */
export function abortGatewayAgentRun(params: { runId: string; stopReason: string; abortReason: AbortReason }): boolean {
  const context = getPluginRuntimeGatewayRequestScope()?.context ?? getFallbackGatewayContext();
  const active = context?.chatAbortControllers.get(params.runId);
  if (!context || !active) {
    return false;
  }
  return abortChatRunById(
    {
      chatAbortControllers: context.chatAbortControllers,
      chatRunBuffers: context.chatRunBuffers,
      chatDeltaSentAt: context.chatDeltaSentAt,
      chatDeltaLastBroadcastLen: context.chatDeltaLastBroadcastLen,
      chatAbortedRuns: context.chatAbortedRuns,
      removeChatRun: context.removeChatRun,
      agentRunSeq: context.agentRunSeq,
      broadcast: context.broadcast,
      nodeSendToSession: context.nodeSendToSession,
    },
    {
      runId: params.runId,
      sessionKey: active.sessionKey,
      stopReason: params.stopReason,
      abortReason: params.abortReason,
    },
  ).aborted;
}

type PluginSubagentOverridePolicy = {
  allowModelOverride: boolean;
  allowAnyModel: boolean;
  hasConfiguredAllowlist: boolean;
  allowedModels: Set<string>;
};

type PluginSubagentPolicyState = {
  policies: Record<string, PluginSubagentOverridePolicy>;
};

const PLUGIN_SUBAGENT_POLICY_STATE_KEY: unique symbol = Symbol.for("player-one.pluginSubagentOverridePolicyState");

const pluginSubagentPolicyState = resolveGlobalSingleton<PluginSubagentPolicyState>(
  PLUGIN_SUBAGENT_POLICY_STATE_KEY,
  () => ({
    policies: {},
  }),
);

function normalizeAllowedModelRef(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed === "*") {
    return "*";
  }
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash >= trimmed.length - 1) {
    return null;
  }
  const providerRaw = trimmed.slice(0, slash).trim();
  const modelRaw = trimmed.slice(slash + 1).trim();
  if (!providerRaw || !modelRaw) {
    return null;
  }
  const normalized = normalizeModelRef(providerRaw, modelRaw);
  return `${normalized.provider}/${normalized.model}`;
}

function setPluginSubagentOverridePolicies(cfg: ReturnType<typeof loadConfig>): void {
  const normalized = normalizePluginsConfig(cfg.plugins);
  const policies: PluginSubagentPolicyState["policies"] = {};
  for (const [pluginId, entry] of Object.entries(normalized.entries)) {
    const allowModelOverride = entry.subagent?.allowModelOverride === true;
    const hasConfiguredAllowlist = entry.subagent?.hasAllowedModelsConfig === true;
    const configuredAllowedModels = entry.subagent?.allowedModels ?? [];
    const allowedModels = new Set<string>();
    let allowAnyModel = false;
    for (const modelRef of configuredAllowedModels) {
      const normalizedModelRef = normalizeAllowedModelRef(modelRef);
      if (!normalizedModelRef) {
        continue;
      }
      if (normalizedModelRef === "*") {
        allowAnyModel = true;
        continue;
      }
      allowedModels.add(normalizedModelRef);
    }
    if (!allowModelOverride && !hasConfiguredAllowlist && allowedModels.size === 0 && !allowAnyModel) {
      continue;
    }
    policies[pluginId] = {
      allowModelOverride,
      allowAnyModel,
      hasConfiguredAllowlist,
      allowedModels,
    };
  }
  pluginSubagentPolicyState.policies = policies;
}

function authorizeFallbackModelOverride(params: {
  pluginId?: string;
  provider?: string;
  model?: string;
}): { allowed: true } | { allowed: false; reason: string } {
  const pluginId = params.pluginId?.trim();
  if (!pluginId) {
    return {
      allowed: false,
      reason: "provider/model override requires plugin identity in fallback subagent runs.",
    };
  }
  const policy = pluginSubagentPolicyState.policies[pluginId];
  if (!policy?.allowModelOverride) {
    return {
      allowed: false,
      reason:
        `plugin "${pluginId}" is not trusted for fallback provider/model override requests. ` +
        "Set plugins.entries.<id>.subagent.allowModelOverride to trust it.",
    };
  }
  if (policy.allowAnyModel) {
    return { allowed: true };
  }
  if (policy.hasConfiguredAllowlist && policy.allowedModels.size === 0) {
    return {
      allowed: false,
      reason: `plugin "${pluginId}" configured subagent.allowedModels, but none of the entries normalized to a valid provider/model target.`,
    };
  }
  if (policy.allowedModels.size === 0) {
    return { allowed: true };
  }
  const requestedModelRef = resolveRequestedFallbackModelRef(params);
  if (!requestedModelRef) {
    return {
      allowed: false,
      reason:
        "fallback provider/model overrides that use an allowlist must resolve to a canonical provider/model target.",
    };
  }
  if (policy.allowedModels.has(requestedModelRef)) {
    return { allowed: true };
  }
  return {
    allowed: false,
    reason: `model override "${requestedModelRef}" is not allowlisted for plugin "${pluginId}".`,
  };
}

function resolveRequestedFallbackModelRef(params: { provider?: string; model?: string }): string | null {
  if (params.provider && params.model) {
    const normalizedRequest = normalizeModelRef(params.provider, params.model);
    return `${normalizedRequest.provider}/${normalizedRequest.model}`;
  }
  const rawModel = params.model?.trim();
  if (!rawModel || !rawModel.includes("/")) {
    return null;
  }
  const parsed = parseModelRef(rawModel, "");
  if (!parsed?.provider || !parsed.model) {
    return null;
  }
  return `${parsed.provider}/${parsed.model}`;
}

// ── Origins a plugin states (`sessions/message-origin.ts`) ──────────

/**
 * A turn a plugin acts for, with any origin it states narrowed by what the
 * runtime holds: the named run's (the spawn narrows by it), else the
 * requesting session's report origin. A plugin may narrow an origin, never
 * widen it.
 */
function narrowPluginStatedTurn(turn: OperatorDeviceTurn, requesterSessionKey: string): OperatorDeviceTurn {
  if (!turn.origin || turn.runId?.trim()) {
    return turn;
  }
  // The requester's report, with the scheduled jobs it descends from, which the narrowed turn keeps.
  return { ...turn, origin: narrowStatedOrigin(turn.origin, reportTurnFor({ sessionKey: requesterSessionKey })) };
}

/** A message a plugin starts a run with: an origin it states is narrowed by the target session's report origin. */
function narrowPluginStatedProvenance(
  provenance: InputProvenance,
  sessionKey: string,
  inputSystemEntry?: unknown,
): InputProvenance {
  if (provenance.origin === undefined) {
    return provenance;
  }
  const { origin: stated, scheduledJobs: named, scheduledJobMakers: namedMakers, ...rest } = provenance;
  const report = reportTurnFor({ sessionKey });
  const flowRunId = readFlowInputSource(provenance)?.runId;
  // A flow's message is held to its run's recorded maker (`flowdown/builds/maker-origin.ts`), and a Fast voice
  // `voice-request` is held to its live call's authenticated starter and target session standing
  // (`voice/voice-request-held-turn.ts`), never the caller's word.
  const held = flowRunId
    ? flowRunHeldTurn(report, flowRunId)
    : voiceRequestHeldTurn(report, {
        sessionKey,
        inputSystemEntry,
        pluginId: getPluginRuntimeGatewayRequestScope()?.pluginId,
      });
  // Narrowed by the target session's report, whose scheduled jobs it carries beside any it names.
  return {
    ...rest,
    ...turnProvenanceStamp(
      narrowStatedOrigin(
        { origin: stated, passedOn: true, scheduledJobs: named, scheduledJobMakers: namedMakers },
        held,
      ),
    ),
  };
}

/**
 * The sending turn of a send or post a LOADED plugin makes (`plugins/registry.ts` runs it in the plugin's scope): the
 * plugin's, outside (`LOADED_PLUGIN_ORIGIN`), or the named sender's own when that is more outside, so a plugin that
 * names an inside session as its sender carries no inside origin (T-inside-rule, items 8 and 10). Undefined for the
 * runtime's own callers, whose sender's origin the team-chat runtime reads as before.
 */
function loadedPluginSenderTurn(fromSessionKey: string): OperatorDeviceTurn | undefined {
  if (!getPluginRuntimeGatewayRequestScope()?.pluginId) {
    return undefined;
  }
  return {
    sessionKey: fromSessionKey,
    origin: narrowStatedOrigin({ origin: LOADED_PLUGIN_ORIGIN, passedOn: true }, noticeTurnForSession(fromSessionKey)),
  };
}

// ── Internal gateway dispatch for plugin runtime ────────────────────

function createSyntheticOperatorClient(params?: {
  allowModelOverride?: boolean;
  allowInternalSystemEntry?: boolean;
  allowEphemeralSessionDelete?: boolean;
  allowRemoteAuthorAttribution?: boolean;
  allowMessageOrigin?: boolean;
  engramAdmission?: object;
  trustedRunAuthority?: "owner";
  ownerTurnAuthority?: true;
  scopes?: string[];
}): GatewayRequestOptions["client"] {
  return {
    connect: {
      minProtocol: PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      client: {
        id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
        version: "internal",
        platform: "node",
        mode: GATEWAY_CLIENT_MODES.BACKEND,
      },
      role: "operator",
      scopes: params?.scopes ?? [WRITE_SCOPE],
    },
    internal: {
      syntheticOperator: true,
      allowModelOverride: params?.allowModelOverride === true,
      allowInternalSystemEntry: params?.allowInternalSystemEntry === true,
      allowEphemeralSessionDelete: params?.allowEphemeralSessionDelete === true,
      allowRemoteAuthorAttribution: params?.allowRemoteAuthorAttribution === true,
      allowMessageOrigin: params?.allowMessageOrigin === true,
      ...(params?.trustedRunAuthority ? { trustedRunAuthority: params.trustedRunAuthority } : {}),
      ...(params?.ownerTurnAuthority ? { ownerTurnAuthority: params.ownerTurnAuthority } : {}),
      ...(params?.engramAdmission ? { engramAdmission: params.engramAdmission } : {}),
    },
  };
}

function hasAdminScope(client: GatewayRequestOptions["client"]): boolean {
  const scopes = Array.isArray(client?.connect?.scopes) ? client.connect.scopes : [];
  return scopes.includes(ADMIN_SCOPE);
}

function canClientUseModelOverride(client: GatewayRequestOptions["client"]): boolean {
  return hasAdminScope(client) || client?.internal?.allowModelOverride === true;
}

function withoutAmbientTrustedRunAuthority(client: GatewayRequestOptions["client"]): GatewayRequestOptions["client"] {
  if (
    !client?.internal?.trustedRunAuthority &&
    !client?.internal?.ownerTurnAuthority &&
    !client?.internal?.allowPoolOverride &&
    !client?.internal?.operatorQueuedMessage &&
    !client?.internal?.primaryOperatorQueued &&
    !client?.internal?.inboundReadGrants &&
    !client?.internal?.harnessReplyNote &&
    !client?.internal?.queuedCardPress &&
    !client?.internal?.withdrawSignal
  ) {
    return client;
  }
  // The owner's one turn is as un-inheritable as a trusted run: a nested
  // dispatch from inside it runs as the runtime, never as that turn.
  // So are a queued row's pool stamp, its operator's origin, its turn-scoped file read grants, its runtime-authored
  // Inbox note, its card's answer and its withdrawal signal: each applies to that row's own `agent` call alone.
  const {
    trustedRunAuthority: _trustedRunAuthority,
    ownerTurnAuthority: _ownerTurnAuthority,
    allowPoolOverride: _allowPoolOverride,
    operatorQueuedMessage: _operatorQueuedMessage,
    primaryOperatorQueued: _primaryOperatorQueued,
    inboundReadGrants: _inboundReadGrants,
    harnessReplyNote: _harnessReplyNote,
    queuedCardPress: _queuedCardPress,
    withdrawSignal: _withdrawSignal,
    ...internal
  } = client.internal;
  return {
    ...client,
    internal,
  };
}

/**
 * The ambient client a nested in-process dispatch may run as.
 *
 * A coding harness's client (`internal.apiKeyCaller`) is only ever the
 * top-level caller of the methods its tools name. What those handlers do
 * in-process, a queued turn's `agent` call say, runs as the runtime: the
 * harness's allowlist would refuse it, and nothing the harness did asked for
 * it. So that client is never inherited, and the synthetic client stands in,
 * exactly as when there is no ambient client. Who said what still rides on the
 * input's provenance, which never makes a remote peer the owner.
 */
function inheritableAmbientClient(
  client: GatewayRequestOptions["client"] | undefined,
): GatewayRequestOptions["client"] | undefined {
  return client?.internal?.apiKeyCaller ? null : client;
}

async function dispatchGatewayMethod<T>(
  method: string,
  params: Record<string, unknown>,
  options?: {
    allowSyntheticModelOverride?: boolean;
    allowInternalSystemEntry?: boolean;
    allowEphemeralSessionDelete?: boolean;
    allowRemoteAuthorAttribution?: boolean;
    allowMessageOrigin?: boolean;
    engramAdmission?: object;
    trustedRunAuthority?: "owner";
    ownerTurnAuthority?: true;
    /** Only for a durable row's own dispatch whose pool override the gateway stamped (`poolOverrideAuthorized`). */
    allowPoolOverride?: true;
    /** Only for a durable row's own dispatch of a message the operator's connection queued. */
    operatorQueuedMessage?: true;
    primaryOperatorQueued?: true;
    /** Only for a durable row's own dispatch carrying re-verified turn-scoped file read grants. */
    inboundReadGrants?: readonly VerifiedInboundFileReadGrant[];
    /** Only for a durable row's own dispatch carrying runtime-authored Inbox/attachment lines for a coding app. */
    harnessReplyNote?: string;
    /** Only for a durable row's own dispatch of an answer the card's door accepted when it was queued. */
    queuedCardPress?: { uiId: string; pressKey: string };
    /** Only for durable `session-input` queue dispatches so failed attempts can retry cleanly. */
    sessionInputDispatch?: true;
    /** Only for a durable non-composer row's own dispatch: withdraws the turn while queued before it begins. */
    withdrawSignal?: AbortSignal;
    syntheticScopes?: string[];
    forceSyntheticClient?: boolean;
  },
): Promise<T> {
  const scope = getPluginRuntimeGatewayRequestScope();
  const context = scope?.context ?? getFallbackGatewayContext();
  const isWebchatConnect = scope?.isWebchatConnect ?? (() => false);
  if (!context) {
    throw new Error(
      `Plugin subagent dispatch requires a gateway request scope (method: ${method}). No scope set and no fallback context available.`,
    );
  }

  const baseClient = withoutAmbientTrustedRunAuthority(
    (options?.forceSyntheticClient ? undefined : inheritableAmbientClient(scope?.client)) ??
      createSyntheticOperatorClient({
        allowModelOverride: options?.allowSyntheticModelOverride === true,
        allowInternalSystemEntry: options?.allowInternalSystemEntry === true,
        allowEphemeralSessionDelete: options?.allowEphemeralSessionDelete === true,
        allowRemoteAuthorAttribution: options?.allowRemoteAuthorAttribution === true,
        allowMessageOrigin: options?.allowMessageOrigin === true,
        engramAdmission: options?.engramAdmission,
        trustedRunAuthority: options?.trustedRunAuthority,
        ownerTurnAuthority: options?.ownerTurnAuthority,
        scopes: options?.syntheticScopes,
      }),
  );
  const addInternalPermission =
    options?.allowInternalSystemEntry === true ||
    options?.allowEphemeralSessionDelete === true ||
    options?.allowRemoteAuthorAttribution === true ||
    options?.allowMessageOrigin === true ||
    options?.engramAdmission !== undefined ||
    options?.trustedRunAuthority !== undefined ||
    options?.ownerTurnAuthority !== undefined ||
    options?.allowPoolOverride === true ||
    options?.operatorQueuedMessage === true ||
    options?.primaryOperatorQueued === true ||
    Boolean(options?.inboundReadGrants?.length) ||
    Boolean(options?.harnessReplyNote) ||
    options?.queuedCardPress !== undefined ||
    options?.sessionInputDispatch === true ||
    options?.withdrawSignal !== undefined;
  const requestClient =
    addInternalPermission && baseClient
      ? {
          ...baseClient,
          internal: {
            ...baseClient.internal,
            ...(options?.allowInternalSystemEntry ? { allowInternalSystemEntry: true } : {}),
            ...(options?.allowEphemeralSessionDelete ? { allowEphemeralSessionDelete: true } : {}),
            ...(options?.allowRemoteAuthorAttribution ? { allowRemoteAuthorAttribution: true } : {}),
            ...(options?.allowMessageOrigin ? { allowMessageOrigin: true } : {}),
            ...(options?.engramAdmission ? { engramAdmission: options.engramAdmission } : {}),
            ...(options?.trustedRunAuthority ? { trustedRunAuthority: options.trustedRunAuthority } : {}),
            ...(options?.ownerTurnAuthority ? { ownerTurnAuthority: options.ownerTurnAuthority } : {}),
            ...(options?.allowPoolOverride ? { allowPoolOverride: true as const } : {}),
            ...(options?.operatorQueuedMessage ? { operatorQueuedMessage: true as const } : {}),
            ...(options?.primaryOperatorQueued ? { primaryOperatorQueued: true as const } : {}),
            ...(options?.inboundReadGrants?.length ? { inboundReadGrants: options.inboundReadGrants } : {}),
            ...(options?.harnessReplyNote ? { harnessReplyNote: options.harnessReplyNote } : {}),
            ...(options?.queuedCardPress ? { queuedCardPress: options.queuedCardPress } : {}),
            ...(options?.sessionInputDispatch ? { sessionInputDispatch: true as const } : {}),
            ...(options?.withdrawSignal ? { withdrawSignal: options.withdrawSignal } : {}),
          },
        }
      : baseClient;

  return await invokeGatewayMethod<T>({
    requestIdPrefix: "plugin-subagent",
    method,
    params,
    client: requestClient,
    context,
    isWebchatConnect,
  });
}

/**
 * Runs one gateway method in-process as `client` and reads its answer back:
 * the payload, or a thrown refusal. The one reader for both in-process
 * dispatchers below.
 */
async function invokeGatewayMethod<T>(request: {
  /** Names the caller in the request id the gateway logs. */
  requestIdPrefix: string;
  method: string;
  params: Record<string, unknown>;
  client: GatewayRequestOptions["client"];
  context: GatewayRequestContext;
  isWebchatConnect: GatewayRequestOptions["isWebchatConnect"];
  /**
   * The handlers a WebSocket connection reaches beyond the core map (exec
   * approvals, permission requests, secrets, plugin methods). Left out, only
   * the core map answers.
   */
  extraHandlers?: GatewayRequestHandlers;
}): Promise<T> {
  const { requestIdPrefix, method, params, client, context, isWebchatConnect, extraHandlers } = request;
  let result: { ok: boolean; payload?: unknown; error?: ErrorShape } | undefined;
  await handleGatewayRequest({
    req: {
      type: "req",
      id: `${requestIdPrefix}-${randomUUID()}`,
      method,
      params,
    },
    client,
    isWebchatConnect,
    respond: (ok, payload, error) => {
      if (!result) {
        result = { ok, payload, error };
      }
    },
    context,
    ...(extraHandlers ? { extraHandlers } : {}),
  });

  if (!result) {
    throw new Error(`Gateway method "${method}" completed without a response.`);
  }
  if (!result.ok) {
    // The same two carriers the WS client reads; the rule sits beside
    // `errorShape` in `protocol/schema/error-codes.ts`.
    // Reading only `result.error` showed a plugin subagent
    // `Runtime method "x" failed.` for every DELIBERATE refusal -- the ones
    // that answer `respond(false, { error, message })` and put the sentence in
    // the payload -- while an unknown method or a thrown handler came through.
    // The refusal was in hand and was thrown away.
    const refusal = resolveGatewayErrorShape(result.error, result.payload, `Gateway method "${method}" failed.`);
    const failure = new Error(refusal.message);
    // A caller that branches on the refusal reads this rather than parsing
    // the sentence back apart (the MCP tool context does). Named as the WS
    // client names it.
    if (refusal.code !== undefined) {
      (failure as Error & { gatewayCode?: string }).gatewayCode = refusal.code;
    }
    if (refusal.details !== undefined) {
      (failure as Error & { gatewayDetails?: unknown }).gatewayDetails = refusal.details;
    }
    throw failure;
  }
  return result.payload as T;
}

/**
 * The synthetic client a coding harness's key calls as. Role operator with
 * `operator.write`, and `connect` always present, because a client without
 * `connect` bypasses authorization altogether. What the harness may actually
 * reach is `internal.apiKeyCaller.allowedMethods`, which
 * `authorizeGatewayMethod` checks before any other rule; the operator scope
 * only lets the allowed methods past the ordinary checks behind it.
 */
function createApiKeyCallerClient(caller: ApiKeyCaller): GatewayRequestOptions["client"] {
  return {
    connect: {
      minProtocol: PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      client: {
        id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
        displayName: caller.displayName,
        version: "internal",
        platform: "node",
        mode: GATEWAY_CLIENT_MODES.BACKEND,
      },
      role: "operator",
      scopes: [WRITE_SCOPE],
    },
    internal: { apiKeyCaller: caller },
  };
}

/** For tests that dispatch through the ambient request scope, as a plugin runtime does. */
export const __testing = { dispatchGatewayMethod, loadedPluginSenderTurn };

/**
 * Calls one gateway method as a coding harness (private-repo/1p/plans/easy-mcp/PLAN.md,
 * "The caller identity"). Resolves with the payload, throws on refusal.
 *
 * Always on the fallback context: `/mcp` is an HTTP route, so there is no
 * ambient request scope, and an ambient client (a WebSocket operator's, say)
 * must never stand in for the harness.
 */
export async function dispatchGatewayMethodAs<T = unknown>(
  method: string,
  params: Record<string, unknown>,
  caller: ApiKeyCaller,
): Promise<T> {
  const context = getFallbackGatewayContext();
  if (!context) {
    throw new Error(`Gateway dispatch as an API key needs the runtime context (method: ${method}); none is set.`);
  }
  return await invokeGatewayMethod<T>({
    requestIdPrefix: "mcp",
    method,
    params,
    client: createApiKeyCallerClient(caller),
    context,
    isWebchatConnect: () => false,
  });
}

/**
 * Answers an exec approval as the web card does (`exec.approval.resolve`),
 * for a button pressed in a channel chat (infra/exec-approval-chat.ts). The
 * press was already checked to be the operator's; the caller holds only the
 * approvals scope, never an ambient caller's, and is named by the channel it
 * came from, which the card's "answered by" shows.
 *
 * `exec.approval.resolve` is not a core method: the gateway builds it per
 * approval manager and hands it to WebSocket connections as an extra handler.
 * So the press goes through the same dispatch with the same `extraHandlers`
 * and request context the web UI's connection uses, and reaches the same
 * handler: its decision rules, its scope check, its "resolved" broadcast.
 * Through the core map alone it was "unknown method" (mai, 2026-09-27).
 */
export async function resolveExecApprovalAsChatButton(params: {
  approvalId: string;
  decision: "allow-once" | "allow-always" | "deny";
  resolvedBy: string;
  context: GatewayRequestContext;
  extraHandlers: GatewayRequestHandlers;
}): Promise<void> {
  await invokeGatewayMethod({
    extraHandlers: params.extraHandlers,
    requestIdPrefix: "chat-approval",
    method: "exec.approval.resolve",
    params: { id: params.approvalId, decision: params.decision },
    client: {
      connect: {
        minProtocol: PROTOCOL_VERSION,
        maxProtocol: PROTOCOL_VERSION,
        client: {
          id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
          displayName: params.resolvedBy,
          version: "internal",
          platform: "node",
          mode: GATEWAY_CLIENT_MODES.BACKEND,
        },
        role: "operator",
        scopes: [APPROVALS_SCOPE],
      },
      internal: {
        operatorDirectApproval: true,
      },
    },
    context: params.context,
    isWebchatConnect: () => false,
  });
}

function createGatewaySubagentRuntime(options?: {
  /** Present only while dispatching one validated durable session-input row. */
  sessionInputRow?: {
    runAuthority?: "owner";
    modelOverrideAuthorized?: true;
    ownerTurnAuthorized?: true;
    /** The row's owner-connection pool stamp (`poolOverrideAuthorized`). */
    poolOverrideAuthorized?: true;
    /** The operator's own connection queued the row's message (`isOperatorQueuedMessage`). */
    operatorQueuedMessage?: true;
    primaryOperatorQueued?: true;
    /** When the row was queued: a harness turn it starts cuts only an older turn (`AcpRunTurnInput.queuedAt`). */
    queuedAt?: number;
    /** Queued UI card press payload (`uiResponse`) from the server-held composer queue (T-1214). */
    uiResponse?: unknown;
    /** Re-verified workspace files this queued turn may read on an outside turn, for this turn only. */
    inboundReadGrants?: readonly VerifiedInboundFileReadGrant[];
    /** Runtime-authored Inbox entry context and missing/unavailable attachment lines for an ACP coding-app turn. */
    harnessReplyNote?: string;
    /** The card's door accepted that press when it was queued (`cardPressAccepted`), under this key. */
    queuedCardPress?: { uiId: string; pressKey: string };
    /** Withdraws a queued non-composer turn before it begins so the operator's waiting messages run first. */
    withdrawSignal?: AbortSignal;
  };
}): PluginRuntime["subagent"] {
  const getSessionMessages: PluginRuntime["subagent"]["getSessionMessages"] = async (params) => {
    const payload = await dispatchGatewayMethod<{ messages?: unknown[] }>("sessions.get", {
      key: params.sessionKey,
      ...(params.limit != null && { limit: params.limit }),
    });
    return { messages: Array.isArray(payload?.messages) ? payload.messages : [] };
  };

  return {
    async spawn(params) {
      const result = await spawnSubagentDirect(
        {
          task: params.task,
          title: params.title,
          description: params.description,
          label: params.label,
          agentId: params.agentId,
          sessionKey: params.sessionKey,
          model: params.model,
          thinking: params.thinking,
          ...(params.autoModel ? { autoModel: true as const } : {}),
          routeRole: params.routeRole,
          ...(params.compaction ? { compaction: params.compaction } : {}),
          mode: "run",
          cleanup: params.cleanup ?? "keep",
          expectsCompletionMessage: params.expectsCompletionMessage,
          suppressCompletionAnnounce: params.suppressCompletionAnnounce,
          inputProvenance: params.inputProvenance,
          teamChat: params.teamChat,
        },
        {
          agentSessionKey: params.requesterSessionKey,
          ...(params.requesterDeviceTurn
            ? { operatorDeviceTurn: narrowPluginStatedTurn(params.requesterDeviceTurn, params.requesterSessionKey) }
            : {}),
        },
      );
      if (
        result.status !== "accepted" ||
        typeof result.runId !== "string" ||
        !result.runId ||
        typeof result.childSessionKey !== "string" ||
        !result.childSessionKey
      ) {
        throw new Error(result.error || "Subagent spawn was not accepted.");
      }
      return { runId: result.runId, childSessionKey: result.childSessionKey };
    },
    async post(params) {
      const pluginSender = loadedPluginSenderTurn(params.fromSessionKey);
      const execute = createAgentChatRuntime({
        agentSessionKey: params.fromSessionKey,
        teamChatChain: params.teamChatChain,
        ...(pluginSender ? { operatorDeviceTurn: pluginSender } : {}),
      });
      const result = await execute({
        action: "post",
        sessionKey: params.targetSessionKey,
        message: params.message,
        jobId: params.jobId,
        taskId: params.taskId,
        idempotencyKey: params.idempotencyKey,
      });
      const details = result.details as
        | {
            status?: unknown;
            postId?: unknown;
            sessionKey?: unknown;
            thread?: { threadId?: unknown };
            teamChatMessages?: unknown;
            error?: unknown;
          }
        | undefined;
      if (
        details?.status !== "posted" ||
        typeof details.postId !== "string" ||
        typeof details.thread?.threadId !== "string"
      ) {
        throw new Error(typeof details?.error === "string" ? details.error : "Team chat post failed.");
      }
      return {
        postId: details.postId,
        threadId: details.thread.threadId,
        ...(typeof details.sessionKey === "string" ? { sessionKey: details.sessionKey } : {}),
        ...(Array.isArray(details.teamChatMessages) ? { teamChatMessages: details.teamChatMessages } : {}),
      };
    },
    async send(params) {
      const pluginSender = loadedPluginSenderTurn(params.fromSessionKey);
      const execute = createAgentChatRuntime({
        agentSessionKey: params.fromSessionKey,
        ...(pluginSender ? { operatorDeviceTurn: pluginSender } : {}),
        agentChannel: params.channel,
        agentAccountId: params.accountId,
        agentTo: params.to,
        agentThreadId: params.threadId,
        agentGroupId: params.groupId,
        agentGroupChannel: params.groupChannel,
        agentGroupSpace: params.groupSpace,
        teamChatChain: params.teamChatChain,
      });
      const result = await execute({
        action: "send",
        sessionKey: params.targetSessionKey,
        message: params.message,
        jobId: params.jobId,
        taskId: params.taskId,
        replyTo: params.replyTo,
        idempotencyKey: params.idempotencyKey,
      });
      const details = result.details as
        | {
            status?: unknown;
            runId?: unknown;
            replyId?: unknown;
            deliveryId?: unknown;
            sessionKey?: unknown;
            thread?: { threadId?: unknown };
            teamChatMessages?: unknown;
            error?: unknown;
          }
        | undefined;
      if (
        details?.status !== "accepted" ||
        typeof details.runId !== "string" ||
        typeof details.replyId !== "string" ||
        typeof details.deliveryId !== "string" ||
        typeof details.thread?.threadId !== "string"
      ) {
        throw new Error(typeof details?.error === "string" ? details.error : "Team chat send failed.");
      }
      return {
        status: "accepted",
        runId: details.runId,
        replyId: details.replyId,
        deliveryId: details.deliveryId,
        threadId: details.thread.threadId,
        ...(typeof details.sessionKey === "string" ? { sessionKey: details.sessionKey } : {}),
        ...(Array.isArray(details.teamChatMessages) ? { teamChatMessages: details.teamChatMessages } : {}),
      };
    },
    async run(params) {
      const scope = getPluginRuntimeGatewayRequestScope();
      const directOverrideRequested = Boolean(params.provider || params.model);
      const sessionModelOverrideRequested = Boolean(
        params.sessionOverrides &&
        Object.prototype.hasOwnProperty.call(params.sessionOverrides, "model") &&
        params.sessionOverrides.model !== undefined,
      );
      const overrideRequested = directOverrideRequested || sessionModelOverrideRequested;
      const durableSessionInput = options?.sessionInputRow !== undefined;
      // A harness's client is withheld here as it is from the dispatch below,
      // so the plugin's own override policy applies, as with no client at all.
      const requestScopeClient = durableSessionInput ? undefined : inheritableAmbientClient(scope?.client);
      const hasRequestScopeClient = Boolean(requestScopeClient);
      const storedSessionOverrideAllowed =
        durableSessionInput &&
        options.sessionInputRow?.modelOverrideAuthorized === true &&
        (sessionModelOverrideRequested || params.sessionOverrides?.autoModel === true) &&
        !directOverrideRequested;
      let allowOverride =
        storedSessionOverrideAllowed ||
        (hasRequestScopeClient && canClientUseModelOverride(requestScopeClient ?? null));
      let allowSyntheticModelOverride = storedSessionOverrideAllowed;
      // A pool override is applied for a durable row only on its gateway stamp; with none the `agent` RPC refuses it,
      // as it refuses any non-owner caller's.
      const storedPoolOverrideAllowed =
        durableSessionInput &&
        options.sessionInputRow?.poolOverrideAuthorized === true &&
        Boolean(
          params.sessionOverrides &&
          (params.sessionOverrides.poolId !== undefined || params.sessionOverrides.poolCoversChildren !== undefined),
        );
      if (overrideRequested && !allowOverride && !hasRequestScopeClient && !durableSessionInput) {
        const fallbackAuth = authorizeFallbackModelOverride({
          pluginId: scope?.pluginId,
          provider: params.provider,
          model:
            params.model ??
            (typeof params.sessionOverrides?.model === "string" ? params.sessionOverrides.model : undefined),
        });
        if (!fallbackAuth.allowed) {
          throw new Error(fallbackAuth.reason);
        }
        allowOverride = true;
        allowSyntheticModelOverride = true;
      }
      if (overrideRequested && !allowOverride) {
        throw new Error("provider/model override is not authorized for this plugin subagent run.");
      }
      // Capability route (e.g. coding/research workers): declare a routing
      // SCOPE on the run so the model router's built-in capability fallback
      // assigns a catalogue-graded AGENTIC model for that role instead of a
      // fixed model. This is the platform's existing routingScope mechanism
      // (same as the auto-titler's "auto-title" scope) -- it's visible to the
      // UI routing scenarios and sits BELOW operator rules, so an operator's
      // own Coding/Research rule still wins. `agentic`/unknown roles are
      // dropped; an ungraded role resolves to nothing and the worker keeps its
      // normal default route. fail-open.
      const routeRole = params.routeRole?.trim().toLowerCase();
      const roleRoutingScope = routeRole && routeRole !== "agentic" && isKnownRole(routeRole) ? routeRole : undefined;
      // A scope the caller declares outright (a telephone turn's "telephony",
      // carried through the session-input queue) wins over the role-derived one.
      const routingScope = params.routingScope?.trim() || roleRoutingScope;
      // A new key takes the calling session's project before its first turn (`plugin-run-project.ts`).
      filePluginRunSessionInCallerProject({ sessionKey: params.sessionKey, inputProvenance: params.inputProvenance });
      const payload = await dispatchGatewayMethod<{ runId?: string }>(
        "agent",
        {
          sessionKey: params.sessionKey,
          message: params.message,
          ...(params.attachments?.length ? { attachments: params.attachments } : {}),
          deliver: params.deliver ?? false,
          ...(params.channel && { channel: params.channel }),
          ...(params.accountId && { accountId: params.accountId }),
          ...(params.to && { to: params.to }),
          ...(params.threadId != null && { threadId: String(params.threadId) }),
          ...(params.groupId && { groupId: params.groupId }),
          ...(params.groupChannel && { groupChannel: params.groupChannel }),
          ...(params.groupSpace && { groupSpace: params.groupSpace }),
          ...(routingScope && { routingScope }),
          ...(params.routingAccount && { routingAccount: params.routingAccount }),
          ...(allowOverride && params.provider && { provider: params.provider }),
          ...(allowOverride && params.model && { model: params.model }),
          ...(params.sessionOverrides && { sessionOverrides: params.sessionOverrides }),
          ...(params.extraSystemPrompt && { extraSystemPrompt: params.extraSystemPrompt }),
          ...(params.lane && { lane: params.lane }),
          ...(params.idempotencyKey && { idempotencyKey: params.idempotencyKey }),
          ...(params.clientMessageId && { clientMessageId: params.clientMessageId }),
          ...(options?.sessionInputRow?.queuedAt !== undefined && { queuedAt: options.sessionInputRow.queuedAt }),
          ...(options?.sessionInputRow?.uiResponse !== undefined && { uiResponse: options.sessionInputRow.uiResponse }),
          ...(params.routing && { routing: params.routing }),
          ...(params.inputSystemEntry && { inputSystemEntry: params.inputSystemEntry }),
          ...(params.inputSystemEntries && { inputSystemEntries: params.inputSystemEntries }),
          ...(params.suppressAssistantDisplay !== undefined && {
            suppressAssistantDisplay: params.suppressAssistantDisplay,
          }),
          ...(params.inputProvenance && {
            inputProvenance: durableSessionInput
              ? params.inputProvenance
              : narrowPluginStatedProvenance(params.inputProvenance, params.sessionKey, params.inputSystemEntry),
          }),
          ...(params.teamChat && { teamChat: params.teamChat }),
        },
        {
          allowSyntheticModelOverride,
          allowInternalSystemEntry:
            params.inputSystemEntry !== undefined ||
            params.inputSystemEntries !== undefined ||
            params.suppressAssistantDisplay !== undefined ||
            params.clientMessageId !== undefined,
          engramAdmission: params.engramAdmission,
          trustedRunAuthority: options?.sessionInputRow?.runAuthority,
          ownerTurnAuthority: options?.sessionInputRow?.ownerTurnAuthorized,
          ...(storedPoolOverrideAllowed ? { allowPoolOverride: true as const } : {}),
          ...(options?.sessionInputRow?.operatorQueuedMessage ? { operatorQueuedMessage: true as const } : {}),
          ...(options?.sessionInputRow?.primaryOperatorQueued ? { primaryOperatorQueued: true as const } : {}),
          ...(options?.sessionInputRow?.inboundReadGrants?.length
            ? { inboundReadGrants: options.sessionInputRow.inboundReadGrants }
            : {}),
          ...(options?.sessionInputRow?.harnessReplyNote
            ? { harnessReplyNote: options.sessionInputRow.harnessReplyNote }
            : {}),
          ...(options?.sessionInputRow?.queuedCardPress
            ? { queuedCardPress: options.sessionInputRow.queuedCardPress }
            : {}),
          ...(durableSessionInput ? { sessionInputDispatch: true as const } : {}),
          ...(options?.sessionInputRow?.withdrawSignal
            ? { withdrawSignal: options.sessionInputRow.withdrawSignal }
            : {}),
          // Only a validated durable row may carry a remote author, because
          // only a row the ingress wrote has an authenticated peer behind the
          // name. Ambient request scope grants nothing here.
          allowRemoteAuthorAttribution: durableSessionInput,
          // The origin a message carries comes from the runtime: a durable
          // row's from the turn that queued it, and this in-process run's
          // from the code that asked for it (`sessions/message-origin.ts`).
          allowMessageOrigin: true,
          forceSyntheticClient: options?.sessionInputRow !== undefined,
        },
      );
      const runId = payload?.runId;
      if (typeof runId !== "string" || !runId) {
        throw new Error("Gateway agent method returned an invalid runId.");
      }
      return { runId };
    },
    async waitForRun(params) {
      const payload = await dispatchGatewayMethod<unknown>("agent.wait", {
        runId: params.runId,
        ...(params.timeoutMs != null && { timeoutMs: params.timeoutMs }),
      });
      return toSubagentWaitResult(payload);
    },
    getSessionMessages,
    getSessionGroup(params) {
      return loadSessionGroup(params.sessionKey);
    },
    async getSession(params) {
      return getSessionMessages(params);
    },
    async deleteSession(params) {
      await dispatchGatewayMethod(
        "sessions.delete",
        {
          key: params.sessionKey,
          internalDeleteKind: "ephemeral",
          deleteTranscript: params.deleteTranscript ?? true,
        },
        {
          allowEphemeralSessionDelete: true,
          syntheticScopes: [ADMIN_SCOPE],
        },
      );
    },
  };
}

/**
 * Runtime-only dispatch for a durable session-input row. Ambient request
 * authority is ignored; only the narrow run/model authorization stored on
 * that row is delegated to the agent turn.
 */
export async function runGatewaySubagentFromSessionInput(
  params: SubagentRunParams,
  runAuthority?: "owner",
  modelOverrideAuthorized?: true,
  ownerTurnAuthorized?: true,
  queuedAt?: number,
  uiResponse?: unknown,
  poolOverrideAuthorized?: true,
  operatorQueuedMessage?: true,
  inboundReadGrants?: readonly VerifiedInboundFileReadGrant[],
  harnessReplyNote?: string,
  queuedCardPress?: { uiId: string; pressKey: string },
  withdrawSignal?: AbortSignal,
  primaryOperatorQueued?: true,
): Promise<SubagentRunResult> {
  const sessionInputRow = {
    ...(runAuthority ? { runAuthority } : {}),
    ...(modelOverrideAuthorized ? { modelOverrideAuthorized: true as const } : {}),
    ...(ownerTurnAuthorized ? { ownerTurnAuthorized: true as const } : {}),
    ...(poolOverrideAuthorized ? { poolOverrideAuthorized: true as const } : {}),
    ...(operatorQueuedMessage ? { operatorQueuedMessage: true as const } : {}),
    ...(primaryOperatorQueued ? { primaryOperatorQueued: true as const } : {}),
    ...(queuedAt !== undefined ? { queuedAt } : {}),
    ...(uiResponse !== undefined ? { uiResponse } : {}),
    ...(inboundReadGrants?.length ? { inboundReadGrants } : {}),
    ...(harnessReplyNote ? { harnessReplyNote } : {}),
    ...(queuedCardPress ? { queuedCardPress } : {}),
    ...(withdrawSignal ? { withdrawSignal } : {}),
  };
  return await createGatewaySubagentRuntime({ sessionInputRow }).run(params);
}

// ── Plugin loading ──────────────────────────────────────────────────

export function loadGatewayPlugins(params: {
  cfg: ReturnType<typeof loadConfig>;
  workspaceDir: string;
  log: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
    debug: (msg: string) => void;
  };
  coreGatewayHandlers: Record<string, GatewayRequestHandler>;
  baseMethods: string[];
  preferSetupRuntimeForChannelPlugins?: boolean;
  logDiagnostics?: boolean;
}) {
  setPluginSubagentOverridePolicies(params.cfg);
  // Set the process-global gateway subagent runtime BEFORE loading plugins.
  // Runtime-owned registries may already exist from schema loads, so the
  // gateway path opts those runtimes into late binding rather than changing
  // the default subagent behavior for every plugin runtime in the process.
  const gatewaySubagent = createGatewaySubagentRuntime();
  setGatewaySubagentRuntime(gatewaySubagent);

  const pluginRegistry = loadPlayerOnePlugins({
    config: params.cfg,
    workspaceDir: params.workspaceDir,
    onlyPluginIds: resolveGatewayStartupPluginIds({
      config: params.cfg,
      workspaceDir: params.workspaceDir,
      env: process.env,
    }),
    logger: {
      info: (msg) => params.log.info(msg),
      warn: (msg) => params.log.warn(msg),
      error: (msg) => params.log.error(msg),
      debug: (msg) => params.log.debug(msg),
    },
    coreGatewayHandlers: params.coreGatewayHandlers,
    runtimeOptions: {
      allowGatewaySubagentBinding: true,
      allowGatewaySessionInputBinding: true,
      allowGatewayConnectionsBinding: true,
    },
    preferSetupRuntimeForChannelPlugins: params.preferSetupRuntimeForChannelPlugins,
  });
  primeConfiguredBindingRegistry({ cfg: params.cfg });
  const pluginMethods = Object.keys(pluginRegistry.gatewayHandlers);
  const gatewayMethods = Array.from(new Set([...params.baseMethods, ...pluginMethods]));
  if ((params.logDiagnostics ?? true) && pluginRegistry.diagnostics.length > 0) {
    for (const diag of pluginRegistry.diagnostics) {
      const details = [diag.pluginId ? `plugin=${diag.pluginId}` : null, diag.source ? `source=${diag.source}` : null]
        .filter((entry): entry is string => Boolean(entry))
        .join(", ");
      const message = details ? `[plugins] ${diag.message} (${details})` : `[plugins] ${diag.message}`;
      if (diag.level === "error") {
        params.log.error(message);
      } else {
        params.log.info(message);
      }
    }
  }
  return { pluginRegistry, gatewayMethods };
}
