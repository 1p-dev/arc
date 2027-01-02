import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessageEventStream, Context, Model, ProviderStreamOptions } from "@earendil-works/pi-ai";
import { applyAccountPlanCost } from "../agents/account-plan-cost.js";
import { resolvePlayerOneCodingAgentDir } from "../agents/agent-paths.js";
import { ensureAuthProfileStore, listProfilesForProvider, type AuthProfileStore } from "../agents/auth-profiles.js";
import { virtualProfileServesModel } from "../agents/auth-profiles/order.js";
import { AccountKeptOutError, profileIdsOfProvider } from "../agents/auth-profiles/routability.js";
import { isFailoverError } from "../agents/failover-error.js";
import { isNonSecretApiKeyMarker } from "../agents/model-auth-markers.js";
import {
  applyLocalNoAuthHeaderOverride,
  getApiKeyForModel,
  resolveApiKeyForProvider,
  resolveModelAuthMode,
  type ResolvedProviderAuth,
} from "../agents/model-auth.js";
import { getBuiltInApiProvider } from "../agents/pi-api-registry.js";
import { createAnthropicEffortWrapper } from "../agents/pi-embedded-runner/anthropic-stream-wrappers.js";
import {
  BEDROCK_CONVERSE_API,
  bedrockLeastEffortLevel,
  createBedrockRequestShapeWrapper,
} from "../agents/pi-embedded-runner/bedrock-request-shape.js";
import { registerProtocolProxyModelSource } from "../agents/protocol-proxy-model-source.js";
import { endpointServesProvider, prepareProviderDispatch } from "../agents/providers/provider-dispatch-prepare.js";
import { onConnectionWire } from "../agents/providers/row-wire.js";
import { withStreamAuthProfileId } from "../agents/providers/served-model-capture.js";
import { withRequestContract } from "../agents/request-contract.js";
import { readAccountPool, UNREADABLE_ACCOUNT_POOL_ID } from "../agents/routing/pools-store.js";
import { TEST_HARNESS_PROVIDER_ID } from "../agents/test-harness/catalog.js";
import { OUTSIDE_ANY_TURN, type TurnContextInput } from "../agents/turn-use-scope.js";
import { isVoiceOnlyProvider } from "../canon/player-one-voice.js";
import type { PlayerOneConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { accountsWaitingForModelYes } from "./harness-pool/model-yes.js";
import { carriesNonApiKeyCredential, usesCodexWire } from "./protocol-proxy-carried-credentials.js";
import { parseProtocolProxyModel } from "./protocol-proxy-endpoints.js";
import { ProtocolRequestError } from "./protocol-proxy-errors.js";
import { observeProxyUpstreamFetch } from "./protocol-proxy-failure.js";
import { errorClass, logProxyEventOnce, PROXY_LOG_EVENTS } from "./protocol-proxy-log-events.js";
import { loadRawRegistry } from "./protocol-proxy-registry.js";

const log = createSubsystemLogger("gateway/protocol-proxy-inference");

export type ProtocolProxyModel = {
  id: string;
  model: Model<Api>;
  /**
   * The wire row's pre-plan cost before `applyAccountPlanCost` zeroed it for the initially
   * resolved account, so a walk that lands on another account (e.g. a billable router key or
   * direct API key with an operator yes) can restore real pricing rather than booking $0.
   */
  unpricedCost?: Model<Api>["cost"];
  apiKey: string;
  /** The account that serves the call, when the runtime's selector named one. */
  profileId?: string;
  stream: (model: Model<Api>, context: Context, options?: ProviderStreamOptions) => AssistantMessageEventStream;
};

function hasImmutableTransport(model: Model<Api>): boolean {
  return model.provider !== TEST_HARNESS_PROVIDER_ID && getBuiltInApiProvider(model.api) !== undefined;
}

/** Whether a credential was refused because the accounts that could give one are used only when a person picks them. */
function isKeptForPick(error: unknown): boolean {
  return error instanceof AccountKeptOutError || (isFailoverError(error) && error.code === "only_when_picked");
}

/**
 * The credential this instance would use for the model, if any is forwardable.
 * Which kinds may be carried at all is `carriesNonApiKeyCredential`'s answer
 * (protocol-proxy-carried-credentials.ts).
 *
 * The CHOICE is not made here and there is no second ordering: `getApiKeyForModel`
 * is the runtime's own auth path, so the operator's configured account order,
 * cooldown benching and round-robin apply exactly as they do to a chat turn,
 * and an expired OAuth access token is refreshed under the global lock on the
 * way through. The pick names its kind, chat (canon/account-routability.ts):
 * the caller names the model on purpose, but not the account, so an account
 * the rule lets serve chat by itself is taken before one kept out, and a
 * provider whose every account is kept out still serves the model named.
 */
async function resolveForwardableAuth(params: ForwardableAuthParams): Promise<ResolvedProviderAuth | undefined> {
  return (await resolveOwnAuth(params)) ?? (params.modelYesAskedByPool ? await resolveWaitingAuth(params) : undefined);
}

/**
 * A harness's model that waits for the operator's yes on an account of its pool still resolves, on that account: the
 * pool, which every route of a harness's key asks before it sends, leaves the account out and asks the operator
 * (`harness-pool/model-yes.ts`). The credential found here is never sent for a model that waits; for one a person picked,
 * which needs no yes, the pool may serve with it.
 */
async function resolveWaitingAuth(params: ForwardableAuthParams): Promise<ResolvedProviderAuth | undefined> {
  const { model, cfg, agentDir, poolId, turnContext } = params;
  try {
    const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    const members = poolId ? readAccountPool(poolId)?.accountOrder : undefined;
    const waiting = accountsWaitingForModelYes(
      store,
      profileIdsOfProvider(store, model.provider).filter((id) => !members || members.includes(id)),
      { provider: model.provider, modelId: model.id },
    );
    for (const profileId of waiting) {
      const auth = await resolveApiKeyForProvider({
        provider: model.provider,
        cfg,
        store,
        agentDir,
        profileId,
        listed: [profileId],
        ...(poolId ? { poolId } : {}),
        ...(turnContext ? { turnContext } : {}),
        allowProviderPlugins: false,
        ...(carriesNonApiKeyCredential(model, cfg) ? {} : { apiKeyOnly: true }),
      }).catch(() => undefined);
      const apiKey = auth?.apiKey?.trim(); // secret-scan-ok -- a resolved runtime credential, never logged
      if (auth && apiKey && !isNonSecretApiKeyMarker(apiKey)) {
        return { ...auth, apiKey };
      }
    }
  } catch (error) {
    log.warn(`evt=harness-waiting-model-unresolved provider=${model.provider} error=${errorClass(error)}`);
  }
  return undefined;
}

type ForwardableAuthParams = {
  model: Model<Api>;
  cfg?: PlayerOneConfig;
  agentDir: string;
  /** The account a session already ran on, honoured while it is healthy (the selector's own rule). */
  preferredProfile?: string;
  /** Optional active account pool id (e.g. a harness caller's bound pool); omitted uses Default Pool. */
  poolId?: string;
  /** The turn the request is for (`ProtocolProxyCaller.turnContext`), or the listing's `OUTSIDE_ANY_TURN`. */
  turnContext?: TurnContextInput;
  /** Told when the only accounts that could serve are used only when picked. */
  onKeptForPick?: () => void;
  /** The key's pool asks for a model's yes (`ProtocolProxyCaller.modelYesAskedByPool`). */
  modelYesAskedByPool?: boolean;
};

async function resolveOwnAuth(params: ForwardableAuthParams): Promise<ResolvedProviderAuth | undefined> {
  const anyKind = carriesNonApiKeyCredential(params.model, params.cfg);
  const knownMode = resolveModelAuthMode(params.model.provider, params.cfg);
  const refusedMode =
    knownMode === "aws-sdk" || (!anyKind && (knownMode === "oauth" || knownMode === "token" || knownMode === "mixed"));
  if (refusedMode) {
    return undefined;
  }
  try {
    // With keys only, the account order is narrowed to keys before the kept-out
    // ones leave it (model-auth.ts), so a provider whose automatic account is a
    // sign-in this wire cannot carry still answers with its key.
    const auth = await getApiKeyForModel({
      model: params.model,
      cfg: params.cfg,
      agentDir: params.agentDir,
      allowProviderPlugins: false,
      routableFor: "chat",
      // An account behind a switched-off router is still found here: the walk then refuses it, naming the router.
      keepSwitchedOffRouters: true,
      ...(params.poolId ? { poolId: params.poolId } : {}),
      ...(params.preferredProfile ? { preferredProfile: params.preferredProfile } : {}),
      ...(anyKind ? {} : { apiKeyOnly: true }),
      ...(params.turnContext ? { turnContext: params.turnContext } : {}),
      ...(params.poolId || params.modelYesAskedByPool ? {} : { skipTurnedOff: true }), // A pool's walk leaves it out.
    });
    const apiKey = auth.apiKey?.trim();
    if (!apiKey || isNonSecretApiKeyMarker(apiKey)) {
      return undefined;
    }
    // `aws-sdk` carries no secret at all; the other three are real bytes that
    // can go on a request.
    const forwardable = auth.mode === "api-key" || (anyKind && (auth.mode === "oauth" || auth.mode === "token"));
    return forwardable ? { ...auth, apiKey } : undefined;
  } catch (error) {
    if (isKeptForPick(error)) {
      params.onKeptForPick?.();
    }
    // A sign-in the endpoint may carry that cannot be turned into a credential
    // (a refresh the provider refused, a token revoked) leaves its rows out of
    // the listing and answers 404, which looks like a model that does not
    // exist. Say why, with the provider and the failure's class only: never the
    // token, the account or the error's message, which can quote either.
    if (anyKind && (knownMode === "oauth" || knownMode === "token" || knownMode === "mixed")) {
      const failure = errorClass(error);
      logProxyEventOnce(PROXY_LOG_EVENTS.signInUnusable, `${params.model.provider}|${knownMode}|${failure}`, {
        provider: params.model.provider,
        mode: knownMode,
        error: failure,
      });
    }
    return undefined;
  }
}

/**
 * What the endpoint knows of the key calling it: whether it is a harness session's (`harness-pool/caller.ts`), and the
 * turn its request is for (`harness-pool/pool.ts` `proxyRequestTurnUseContext`). With none, the request is judged an
 * unknown turn: from outside (T-1207).
 */
export type ProtocolProxyCaller = {
  harness: boolean;
  turnContext?: TurnContextInput;
  poolId?: string;
  /** Optional canonical `provider/model` allowlist for a plain API key (`undefined` = unrestricted). */
  allowedModels?: ReadonlySet<string>;
  /** A harness's key on a route that keeps `harness` off: its pool asks for a model's yes (`resolveWaitingAuth`). */
  modelYesAskedByPool?: boolean;
};

const poolAsksForYes = (caller: ProtocolProxyCaller) =>
  caller.harness || caller.modelYesAskedByPool ? { modelYesAskedByPool: true } : {};

/**
 * The account's provider readies what its requests need before one is sent (GitHub Copilot's API host for the
 * account, `agents/providers/provider-dispatch-prepare.ts`); the dispatch seam then sends there. A provider that
 * refuses the credential leaves the model unavailable, saying so in the log by provider and error class only.
 */
async function preparedForDispatch(model: Model<Api>, auth: ResolvedProviderAuth, agentDir: string): Promise<boolean> {
  try {
    await prepareProviderDispatch({
      provider: model.provider,
      apiKey: auth.apiKey ?? "",
      ...(auth.profileId ? { profileId: auth.profileId } : {}),
      agentDir,
    });
    return true;
  } catch (error) {
    logProxyEventOnce(PROXY_LOG_EVENTS.signInUnusable, `${model.provider}|dispatch|${errorClass(error)}`, {
      provider: model.provider,
      mode: "dispatch",
      error: errorClass(error),
    });
    return false;
  }
}

async function resolveEligibleModel(params: {
  model: Model<Api>;
  cfg?: PlayerOneConfig;
  agentDir: string;
  preferredProfile?: string;
  caller: ProtocolProxyCaller;
  onKeptForPick?: () => void;
}): Promise<ProtocolProxyModel | undefined> {
  if (params.model.provider === TEST_HARNESS_PROVIDER_ID || isVoiceOnlyProvider(params.model.provider)) {
    return undefined;
  }
  if (!endpointServesProvider(params.model.provider, params.caller)) {
    return undefined;
  }
  const provider = getBuiltInApiProvider(params.model.api);
  if (!provider) {
    return undefined;
  }
  const auth = await resolveForwardableAuth({
    ...params,
    ...(params.caller.poolId ? { poolId: params.caller.poolId } : {}),
    ...(params.caller.turnContext ? { turnContext: params.caller.turnContext } : {}),
    ...poolAsksForYes(params.caller),
  });
  if (!auth?.apiKey || !(await preparedForDispatch(params.model, auth, params.agentDir))) {
    return undefined;
  }
  const wireModel = applyLocalNoAuthHeaderOverride(params.model, auth);
  const model = applyAccountPlanCost(wireModel, auth, {
    agentDir: params.agentDir,
  });
  return {
    id: `${model.provider}/${model.id}`,
    model,
    ...(model !== wireModel ? { unpricedCost: wireModel.cost } : {}),
    apiKey: auth.apiKey,
    ...(auth.profileId ? { profileId: auth.profileId } : {}),
    stream: provider.stream,
  };
}

export type ProtocolProxyModelFilter = {
  /** Only resolve rows whose `model.provider` matches this exact provider id. */
  provider?: string;
  /** Only resolve rows whose connection-wire `model.api` matches this wire. */
  api?: string;
  /** Only resolve rows whose `model.id` is in this set. */
  modelIds?: readonly string[];
  /** Exclude providers matching this predicate before resolving auth. */
  excludeProvider?: (provider: string) => boolean;
  /** Stop after the first eligible model is resolved (existence checks). */
  stopAtFirst?: boolean;
  /** Told when a row is left out because the only accounts that could serve it are used only when picked. */
  onKeptForPick?: () => void;
};

/**
 * The models the endpoint serves the calling key. A provider whose accounts serve only harness sessions (GitHub
 * Copilot) is left out for any other key; with no caller named, the caller is not a harness.
 *
 * When `filter` is provided, rows outside the filter are dropped BEFORE any
 * credential/auth-store lookup, and a qualified `(provider, modelIds)` filter
 * uses direct `registry.find` lookup instead of scanning the full catalogue.
 */
export async function listProtocolProxyModels(
  cfg?: PlayerOneConfig,
  caller: ProtocolProxyCaller = { harness: false },
  filter?: ProtocolProxyModelFilter,
): Promise<ProtocolProxyModel[]> {
  if (caller.poolId === UNREADABLE_ACCOUNT_POOL_ID || caller.allowedModels?.size === 0) {
    return [];
  }
  const agentDir = resolvePlayerOneCodingAgentDir();
  const registry = await loadRawRegistry();
  const unique = new Map<string, Model<Api>>();
  const modelIdSet = filter?.modelIds ? new Set(filter.modelIds) : undefined;

  const considerRow = (row: Model<Api>) => {
    if (filter?.provider && row.provider !== filter.provider) {
      return;
    }
    if (modelIdSet && !modelIdSet.has(row.id)) {
      return;
    }
    if (filter?.excludeProvider?.(row.provider)) {
      return;
    }
    // Each row on the region, base URL and API its provider's connection chose, as on an agent's turn (#165).
    const model = onConnectionWire(row, cfg);
    if (filter?.api && model.api !== filter.api) {
      return;
    }
    const canonicalId = `${model.provider}/${model.id}`;
    if (caller.allowedModels && !caller.allowedModels.has(canonicalId)) {
      return;
    }
    if (!hasImmutableTransport(model) || !endpointServesProvider(model.provider, caller)) {
      return;
    }
    unique.set(canonicalId, model);
  };

  if (filter?.provider && filter.modelIds && filter.modelIds.length > 0) {
    for (const modelId of new Set(filter.modelIds)) {
      const row = registry.find(filter.provider, modelId) as Model<Api> | null;
      if (row && row.provider === filter.provider && row.id === modelId) {
        considerRow(row);
      }
    }
  } else {
    for (const row of registry.getAll()) {
      considerRow(row);
    }
  }

  // One resolution per provider AND per answer to "may a sign-in be carried
  // here": a provider whose rows sit on two wires gets two decisions, so a
  // sign-in its subscription row may carry is never listed against a row
  // where it would land on the wrong upstream. Rows share it only when the
  // same accounts serve them: an account may serve some of its provider's
  // models, and its answer for one says nothing of the others.
  const accountStore = unique.size > 0 ? ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }) : undefined;
  const accountsNotServing = (model: Model<Api>): string =>
    accountStore
      ? listProfilesForProvider(accountStore, model.provider)
          .filter((profileId) => !virtualProfileServesModel(accountStore, profileId, model.id))
          .join("\u0000")
      : "";
  const authByWire = new Map<string, Promise<ResolvedProviderAuth | undefined>>();
  // The account-plan check reads the auth store for every row whose answer depends on the account. It is read once
  // for the whole list, on first need, instead of once per row: on a strict Anthropic request (which lists the
  // models every time) that was a store clone plus a file read per row (T-1480b818ebe6).
  let planStore: AuthProfileStore | undefined;
  const loadPlanStore = () => (planStore ??= ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }));
  const eligible: ProtocolProxyModel[] = [];
  for (const [id, model] of unique) {
    const wireKey = `${model.provider}\u0000${carriesNonApiKeyCredential(model, cfg) ? "any" : "key"}\u0000${accountsNotServing(model)}`;
    let pendingAuth = authByWire.get(wireKey);
    let freshWire = false;
    if (!pendingAuth) {
      // The listing's keys are for the caller's turn: a request that sends with a listed model (the strict Anthropic
      // route) passes its own and is judged as the request is. A caller naming none (a pool's served ids, the API keys
      // page) gets the listing for no turn, and sends nothing with it (T-1207; the guard lists every caller).
      pendingAuth = resolveForwardableAuth({
        model,
        cfg,
        agentDir,
        ...(caller.poolId ? { poolId: caller.poolId } : {}),
        turnContext: caller.turnContext ?? OUTSIDE_ANY_TURN,
        ...poolAsksForYes(caller),
        ...(filter?.onKeptForPick ? { onKeptForPick: filter.onKeptForPick } : {}),
      }).then(async (found) =>
        found?.apiKey && (await preparedForDispatch(model, found, agentDir)) ? found : undefined,
      );
      authByWire.set(wireKey, pendingAuth);
      freshWire = true;
    }
    const auth = await pendingAuth;
    if (freshWire) {
      // A new wire's resolution awaited I/O, during which the store may have changed: read it again on next need
      // (review of #699).
      planStore = undefined;
    }
    const provider = getBuiltInApiProvider(model.api);
    if (!auth?.apiKey || !provider) {
      continue;
    }
    const wireModel = applyLocalNoAuthHeaderOverride(model, auth);
    const resolvedModel = applyAccountPlanCost(wireModel, auth, {
      agentDir,
      loadStore: loadPlanStore,
    });
    eligible.push({
      id,
      model: resolvedModel,
      ...(resolvedModel !== wireModel ? { unpricedCost: wireModel.cost } : {}),
      apiKey: auth.apiKey,
      // The account the key is, so a router account's key is sent through its router (pi-api-registry.ts).
      ...(auth.profileId ? { profileId: auth.profileId } : {}),
      stream: provider.stream,
    });
    if (filter?.stopAtFirst) {
      break;
    }
  }
  return eligible.toSorted((a, b) => a.id.localeCompare(b.id));
}

export async function resolveProtocolProxyModel(params: {
  requested: string | undefined;
  cfg?: PlayerOneConfig;
  preferredProfile?: string;
  /** The calling key; with none named, it is not a harness's. */
  caller?: ProtocolProxyCaller;
  /** Told when the only accounts that could serve the model are used only when picked. */
  onKeptForPick?: () => void;
}): Promise<ProtocolProxyModel | undefined> {
  const parsed = parseProtocolProxyModel(params.requested);
  // Player One Voice only transcribes voice: the proxy never forwards to it.
  if (!parsed || isVoiceOnlyProvider(parsed.provider)) {
    return undefined;
  }
  const caller = params.caller ?? { harness: false };
  if (caller.poolId === UNREADABLE_ACCOUNT_POOL_ID) {
    return undefined;
  }
  const canonicalId = `${parsed.provider}/${parsed.model}`;
  if (caller.allowedModels && !caller.allowedModels.has(canonicalId)) {
    return undefined;
  }
  const agentDir = resolvePlayerOneCodingAgentDir();
  const registry = await loadRawRegistry();
  const row = registry.find(parsed.provider, parsed.model) as Model<Api> | null;
  if (!row || row.provider !== parsed.provider || row.id !== parsed.model) {
    return undefined;
  }
  const resolved = await resolveEligibleModel({
    model: onConnectionWire(row, params.cfg),
    cfg: params.cfg,
    agentDir,
    ...(params.preferredProfile ? { preferredProfile: params.preferredProfile } : {}),
    ...(params.onKeptForPick ? { onKeptForPick: params.onKeptForPick } : {}),
    caller,
  });
  if (!resolved) {
    log.debug?.(`raw proxy model unavailable: ${parsed.provider}/${parsed.model}`);
  }
  return resolved;
}

/** The refusal a proxy client gets for a request that ends on an assistant turn to an `anthropic-messages` row. */
export const PREFILL_REFUSAL =
  "This model does not accept a trailing assistant message (assistant prefill). End the request with a user message.";

/**
 * Refuse a request whose `messages` end on an assistant turn when the row is
 * reached over the Anthropic Messages API (local-ai #8). Anthropic reads a
 * trailing assistant message as a prefill, and every Claude row shipped
 * refuses one with a 400; forwarded, the client got an opaque "upstream
 * inference failed". The chat path drops such a turn, because there it is a
 * transcript left dangling by an aborted run; a proxy client wrote the turn
 * on purpose, so silently dropping it would change what they asked for. The
 * answer is a 400 that says what to change.
 */
export function refuseTrailingAssistantPrefill(model: Pick<Model<Api>, "api">, context: Context): void {
  if (model.api !== "anthropic-messages") {
    return;
  }
  const last = context.messages.at(-1);
  if (last?.role === "assistant") {
    throw new ProtocolRequestError(400, PREFILL_REFUSAL);
  }
}

/**
 * Runs a proxied request. A request to an adaptive Claude row is shaped from
 * the row as a chat turn's is (agents/pi-embedded-runner/anthropic-request-shape.ts):
 * the effort the caller asked for is sent as adaptive thinking rather than
 * pi-ai's budget, which that generation refuses; with none asked for, thinking
 * is left as the caller's request built it; and what the row says the model
 * refuses is stripped. Every other model is sent as the caller built it, held
 * to its row's request contract as on every path (agents/request-contract.ts;
 * these fixed transports bypass the registry seam that applies it elsewhere):
 * no reasoning effort to a row whose effort is not adjustable, an effort off
 * the row's ladder (pi-ai's "none" for a caller that asked for none, to a row
 * that cannot switch thinking off) put on it, no parameter the row refuses, no
 * output cap past the row's, and a forced tool choice as auto where the row
 * refuses one. A request to an
 * `anthropic-messages` row that ends on an assistant turn is refused before
 * anything is sent (refuseTrailingAssistantPrefill).
 *
 * A call on the Codex wire (`openai-codex-responses`) is sent over SSE, with
 * none of the caller's headers, on every row that speaks the wire and not only
 * on the ChatGPT subscription's. pi-ai's Codex client keeps one process-wide
 * WebSocket cache keyed by the session id alone, shared by every Codex row and
 * by the runtime's own agent runs; a cached socket stays signed in as the
 * account that opened it and remembers the last request for continuation. The
 * handlers do pass a session id (the caller's `prompt_cache_key`, scoped to the
 * calling API key), so without this a call could ride another account's
 * socket. `transport: "sse"` never touches that cache, and still sends the
 * cache key in the body and as the `session-id` header, so the caller keeps
 * its cache affinity. It also removes the client's fallback from a failed
 * socket to a second request over SSE, which would run one call twice
 * against the endpoint's rule of no upstream retries.
 */
export function runProtocolProxyModel(params: {
  resolved: ProtocolProxyModel;
  context: Context;
  options?: Omit<ProviderStreamOptions, "apiKey">;
}): AssistantMessageEventStream {
  refuseTrailingAssistantPrefill(params.resolved.model, params.context);
  const options: ProviderStreamOptions & { thinkingEnabled?: boolean; effort?: string } = {
    ...params.options,
    apiKey: params.resolved.apiKey,
  };
  if (usesCodexWire(params.resolved.model)) {
    options.transport = "sse";
    delete options.headers;
  }
  const transport: ProtocolProxyModel["stream"] = (model, context, streamOptions) =>
    params.resolved.stream(
      model,
      context,
      withStreamAuthProfileId(withRequestContract(model, streamOptions), params.resolved.profileId),
    );
  const effort = options.thinkingEnabled === true ? options.effort : undefined;
  // Amazon Bedrock (a vault or environment Bedrock API key; host AWS
  // credentials are never forwardable): pinned to the region of the key's
  // endpoint and shaped from the row (bedrock-request-shape.ts), at the effort
  // the caller asked for. A caller that asked for none gets the row's least
  // reasoning (off where the row has it), never the row's own default: a proxy
  // client that sent no effort did not ask for reasoning, and at a high
  // default Nova would also lose the caller's max_tokens.
  const shaped =
    params.resolved.model.api === BEDROCK_CONVERSE_API
      ? createBedrockRequestShapeWrapper(
          transport as unknown as StreamFn,
          effort ?? bedrockLeastEffortLevel(params.resolved.model.provider, params.resolved.model.id),
        )
      : createAnthropicEffortWrapper(transport as unknown as StreamFn, effort, {
          keepThinkingWithoutLevel: true,
        });
  return observeProxyUpstreamFetch(
    () =>
      shaped(
        params.resolved.model,
        params.context,
        options as Parameters<StreamFn>[2],
      ) as unknown as AssistantMessageEventStream,
  );
}

// Chunk 23 (ruling R10): the kimi harness config reads the lister through the
// slot, so the shipped vault seam stops carrying this module's discovery cone.
// The runtime always evaluates this module (server-methods/api-keys.ts), so
// registration precedes any in-gateway stage call.
// Its reader lists what a harness session's endpoint serves (the harness configs, readHarnessEndpointModels), so the
// list is a harness caller's.
registerProtocolProxyModelSource((cfg) => listProtocolProxyModels(cfg, { harness: true }));
