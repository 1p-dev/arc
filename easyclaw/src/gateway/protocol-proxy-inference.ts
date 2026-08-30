import type {
  Api,
  AssistantMessageEventStream,
  Context,
  Model,
  ProviderStreamOptions,
} from "@earendil-works/pi-ai";
import { registerProtocolProxyModelSource } from "../agents/protocol-proxy-model-source.js";
import { resolveOpenClawAgentDir } from "../agents/agent-paths.js";
import { isNonSecretApiKeyMarker } from "../agents/model-auth-markers.js";
import {
  applyLocalNoAuthHeaderOverride,
  getApiKeyForModel,
  resolveModelAuthMode,
  type ResolvedProviderAuth,
} from "../agents/model-auth.js";
import { getBuiltInApiProvider } from "../agents/pi-api-registry.js";
import {
  discoverAuthStorage,
  discoverModels,
  type DiscoveredModelRegistry,
} from "../agents/pi-model-discovery.js";
import { TEST_HARNESS_PROVIDER_ID } from "../agents/test-harness/catalog.js";
import type { OpenClawConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { parseProtocolProxyModel } from "./protocol-proxy-endpoints.js";

const log = createSubsystemLogger("gateway/protocol-proxy-inference");

export type ProtocolProxyModel = {
  id: string;
  model: Model<Api>;
  apiKey: string;
  stream: (
    model: Model<Api>,
    context: Context,
    options?: ProviderStreamOptions,
  ) => AssistantMessageEventStream;
};

type RawRegistry = Pick<DiscoveredModelRegistry, "find" | "getAll">;

async function loadRawRegistry(): Promise<RawRegistry> {
  const agentDir = resolveOpenClawAgentDir();
  const credentials = discoverAuthStorage(agentDir);
  return discoverModels(credentials, agentDir, {
    apiProviderResolver: getBuiltInApiProvider,
    refreshProviderDiscovery: false,
  });
}

function hasImmutableTransport(model: Model<Api>): boolean {
  return (
    model.provider !== TEST_HARNESS_PROVIDER_ID && getBuiltInApiProvider(model.api) !== undefined
  );
}

async function resolveApiKeyBackedAuth(params: {
  model: Model<Api>;
  cfg?: OpenClawConfig;
  agentDir: string;
}): Promise<ResolvedProviderAuth | undefined> {
  const knownMode = resolveModelAuthMode(params.model.provider, params.cfg);
  if (
    knownMode === "oauth" ||
    knownMode === "token" ||
    knownMode === "mixed" ||
    knownMode === "aws-sdk"
  ) {
    return undefined;
  }
  try {
    const auth = await getApiKeyForModel({
      model: params.model,
      cfg: params.cfg,
      agentDir: params.agentDir,
      allowProviderPlugins: false,
      apiKeyOnly: true,
    });
    const apiKey = auth.apiKey?.trim();
    return auth.mode === "api-key" && apiKey && !isNonSecretApiKeyMarker(apiKey)
      ? { ...auth, apiKey }
      : undefined;
  } catch {
    return undefined;
  }
}

async function resolveEligibleModel(params: {
  model: Model<Api>;
  cfg?: OpenClawConfig;
  agentDir: string;
}): Promise<ProtocolProxyModel | undefined> {
  if (params.model.provider === TEST_HARNESS_PROVIDER_ID) {
    return undefined;
  }
  const provider = getBuiltInApiProvider(params.model.api);
  if (!provider) {
    return undefined;
  }
  const auth = await resolveApiKeyBackedAuth(params);
  if (!auth?.apiKey) {
    return undefined;
  }
  const model = applyLocalNoAuthHeaderOverride(params.model, auth);
  return {
    id: `${model.provider}/${model.id}`,
    model,
    apiKey: auth.apiKey,
    stream: provider.stream,
  };
}

export async function listProtocolProxyModels(cfg?: OpenClawConfig): Promise<ProtocolProxyModel[]> {
  const agentDir = resolveOpenClawAgentDir();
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
      pendingAuth = resolveApiKeyBackedAuth({ model, cfg, agentDir });
      authByProvider.set(model.provider, pendingAuth);
    }
    const auth = await pendingAuth;
    const provider = getBuiltInApiProvider(model.api);
    if (!auth?.apiKey || !provider) {
      continue;
    }
    const resolvedModel = applyLocalNoAuthHeaderOverride(model, auth);
    eligible.push({
      id,
      model: resolvedModel,
      apiKey: auth.apiKey,
      stream: provider.stream,
    });
  }
  return eligible.sort((a, b) => a.id.localeCompare(b.id));
}

export async function resolveProtocolProxyModel(params: {
  requested: string | undefined;
  cfg?: OpenClawConfig;
}): Promise<ProtocolProxyModel | undefined> {
  const parsed = parseProtocolProxyModel(params.requested);
  if (!parsed) {
    return undefined;
  }
  const agentDir = resolveOpenClawAgentDir();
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

export function runProtocolProxyModel(params: {
  resolved: ProtocolProxyModel;
  context: Context;
  options?: Omit<ProviderStreamOptions, "apiKey">;
}): AssistantMessageEventStream {
  return params.resolved.stream(params.resolved.model, params.context, {
    ...params.options,
    apiKey: params.resolved.apiKey,
  });
}

// Chunk 23 (ruling R10): the kimi harness config reads the lister through the
// slot, so the shipped vault seam stops carrying this module's discovery cone.
// The gateway always evaluates this module (server-methods/api-keys.ts), so
// registration precedes any in-gateway stage call.
registerProtocolProxyModelSource(listProtocolProxyModels);
