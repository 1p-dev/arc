import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessageEventStream, Context, Model, ProviderStreamOptions } from "@earendil-works/pi-ai";
import { applyAccountPlanCost } from "../agents/account-plan-cost.js";
import { resolvePlayerOneCodingAgentDir } from "../agents/agent-paths.js";
import { isNonSecretApiKeyMarker } from "../agents/model-auth-markers.js";
import {
  applyLocalNoAuthHeaderOverride,
  getApiKeyForModel,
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
import { discoverAuthStorage, discoverModels, type DiscoveredModelRegistry } from "../agents/pi-model-discovery.js";
import { registerProtocolProxyModelSource } from "../agents/protocol-proxy-model-source.js";
import { withReasoningEffortContract } from "../agents/reasoning-effort-contract.js";
import { TEST_HARNESS_PROVIDER_ID } from "../agents/test-harness/catalog.js";
import { isVoiceOnlyProvider } from "../canon/player-one-voice.js";
import type { PlayerOneConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { parseProtocolProxyModel } from "./protocol-proxy-endpoints.js";
import { ProtocolRequestError } from "./protocol-proxy-errors.js";

const log = createSubsystemLogger("gateway/protocol-proxy-inference");

export type ProtocolProxyModel = {
  id: string;
  model: Model<Api>;
  apiKey: string;
  stream: (model: Model<Api>, context: Context, options?: ProviderStreamOptions) => AssistantMessageEventStream;
};

type RawRegistry = Pick<DiscoveredModelRegistry, "find" | "getAll">;

async function loadRawRegistry(): Promise<RawRegistry> {
  const agentDir = resolvePlayerOneCodingAgentDir();
  const credentials = discoverAuthStorage(agentDir);
  return discoverModels(credentials, agentDir, {
    apiProviderResolver: getBuiltInApiProvider,
    refreshProviderDiscovery: false,
  });
}

function hasImmutableTransport(model: Model<Api>): boolean {
  return model.provider !== TEST_HARNESS_PROVIDER_ID && getBuiltInApiProvider(model.api) !== undefined;
}

/**
 * Whether a credential kind other than a plain API key can be carried to this
 * model's upstream.
 *
 * Only `anthropic-messages`, and not as a preference. pi-ai's own Anthropic client is the one built-in adapter that can send a sign-in. Every other adapter would put an OAuth token in
 * `x-api-key` and earn a 401, so for those the credential must still be a key.
 *
 * Any connected Anthropic account serves Anthropic models. This is where "any type" lives, once,
 * for every endpoint -- the strict path, the translating path and the OpenAI
 * one all read this one list.
 */
function carriesNonApiKeyCredential(model: Model<Api>): boolean {
  return model.api === "anthropic-messages";
}

/**
 * The credential this instance would use for the model, if any is forwardable.
 *
 * The CHOICE is not made here and there is no second ordering: `getApiKeyForModel`
 * is the runtime's own auth path, so the operator's configured account order,
 * cooldown benching and round-robin apply exactly as they do to a chat turn,
 * and an expired OAuth access token is refreshed under the global lock on the
 * way through.
 */
async function resolveForwardableAuth(params: {
  model: Model<Api>;
  cfg?: PlayerOneConfig;
  agentDir: string;
}): Promise<ResolvedProviderAuth | undefined> {
  const anyKind = carriesNonApiKeyCredential(params.model);
  const knownMode = resolveModelAuthMode(params.model.provider, params.cfg);
  const refusedMode =
    knownMode === "aws-sdk" || (!anyKind && (knownMode === "oauth" || knownMode === "token" || knownMode === "mixed"));
  if (refusedMode) {
    return undefined;
  }
  try {
    const auth = await getApiKeyForModel({
      model: params.model,
      cfg: params.cfg,
      agentDir: params.agentDir,
      allowProviderPlugins: false,
      ...(anyKind ? {} : { apiKeyOnly: true }),
    });
    const apiKey = auth.apiKey?.trim();
    if (!apiKey || isNonSecretApiKeyMarker(apiKey)) {
      return undefined;
    }
    // `aws-sdk` carries no secret at all; the other three are real bytes that
    // can go on a request.
    const forwardable = auth.mode === "api-key" || (anyKind && (auth.mode === "oauth" || auth.mode === "token"));
    return forwardable ? { ...auth, apiKey } : undefined;
  } catch {
    return undefined;
  }
}

async function resolveEligibleModel(params: {
  model: Model<Api>;
  cfg?: PlayerOneConfig;
  agentDir: string;
}): Promise<ProtocolProxyModel | undefined> {
  if (params.model.provider === TEST_HARNESS_PROVIDER_ID || isVoiceOnlyProvider(params.model.provider)) {
    return undefined;
  }
  const provider = getBuiltInApiProvider(params.model.api);
  if (!provider) {
    return undefined;
  }
  const auth = await resolveForwardableAuth(params);
  if (!auth?.apiKey) {
    return undefined;
  }
  const model = applyAccountPlanCost(applyLocalNoAuthHeaderOverride(params.model, auth), auth, {
    agentDir: params.agentDir,
  });
  return {
    id: `${model.provider}/${model.id}`,
    model,
    apiKey: auth.apiKey,
    stream: provider.stream,
  };
}

export async function listProtocolProxyModels(cfg?: PlayerOneConfig): Promise<ProtocolProxyModel[]> {
  const agentDir = resolvePlayerOneCodingAgentDir();
  const registry = await loadRawRegistry();
  const unique = new Map<string, Model<Api>>();
  for (const model of registry.getAll()) {
    if (!hasImmutableTransport(model)) {
      continue;
    }
    unique.set(`${model.provider}/${model.id}`, model);
  }

  const authByProvider = new Map<string, Promise<ResolvedProviderAuth | undefined>>();
  const eligible: ProtocolProxyModel[] = [];
  for (const [id, model] of unique) {
    let pendingAuth = authByProvider.get(model.provider);
    if (!pendingAuth) {
      pendingAuth = resolveForwardableAuth({ model, cfg, agentDir });
      authByProvider.set(model.provider, pendingAuth);
    }
    const auth = await pendingAuth;
    const provider = getBuiltInApiProvider(model.api);
    if (!auth?.apiKey || !provider) {
      continue;
    }
    const resolvedModel = applyAccountPlanCost(applyLocalNoAuthHeaderOverride(model, auth), auth, { agentDir });
    eligible.push({
      id,
      model: resolvedModel,
      apiKey: auth.apiKey,
      stream: provider.stream,
    });
  }
  return eligible.toSorted((a, b) => a.id.localeCompare(b.id));
}

export async function resolveProtocolProxyModel(params: {
  requested: string | undefined;
  cfg?: PlayerOneConfig;
}): Promise<ProtocolProxyModel | undefined> {
  const parsed = parseProtocolProxyModel(params.requested);
  // Player One Provider only transcribes voice: the proxy never forwards to it.
  if (!parsed || isVoiceOnlyProvider(parsed.provider)) {
    return undefined;
  }
  const agentDir = resolvePlayerOneCodingAgentDir();
  const registry = await loadRawRegistry();
  const model = registry.find(parsed.provider, parsed.model) as Model<Api> | null;
  if (!model || model.provider !== parsed.provider || model.id !== parsed.model) {
    return undefined;
  }
  const resolved = await resolveEligibleModel({ model, cfg: params.cfg, agentDir });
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
 * refuses is stripped. Every other model is sent as the caller built it, less
 * any reasoning effort to a row whose effort is not adjustable, which no path
 * sends (agents/reasoning-effort-contract.ts; these fixed transports bypass
 * the registry seam that applies it elsewhere). A request to an
 * `anthropic-messages` row that ends on an assistant turn is refused before
 * anything is sent (refuseTrailingAssistantPrefill).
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
  const transport: ProtocolProxyModel["stream"] = (model, context, streamOptions) =>
    params.resolved.stream(model, context, withReasoningEffortContract(model, streamOptions));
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
  return shaped(
    params.resolved.model,
    params.context,
    options as Parameters<StreamFn>[2],
  ) as unknown as AssistantMessageEventStream;
}

// Chunk 23 (ruling R10): the kimi harness config reads the lister through the
// slot, so the shipped vault seam stops carrying this module's discovery cone.
// The runtime always evaluates this module (server-methods/api-keys.ts), so
// registration precedes any in-gateway stage call.
registerProtocolProxyModelSource(listProtocolProxyModels);
