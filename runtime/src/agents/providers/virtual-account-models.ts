import type { ModelRegistry as PiModelRegistry } from "@earendil-works/pi-coding-agent/core/model-registry";
import type { AccountKind } from "../../canon/account-kind.js";
import type { EffortLevel } from "../../catalog/catalogue-format.js";
import {
  curatedRowIdForSpelling,
  curatedRowsForProvider,
  toModelDefinition,
  type CuratedModel,
} from "../../catalog/curated-models.js";
import { INERT_REGISTRATION_API_KEY } from "../../catalog/register-curated-providers.js";
import type { ModelApi, ModelCapabilityGrade, ModelDefinitionConfig } from "../../config/types.models.js";
import { resolveGlobalMap } from "../../shared/global-singleton.js";
import type { AuthProfileStore, VirtualAccountCredential } from "../auth-profiles/types.js";
import { isVirtualAccountCredential } from "../auth-profiles/virtual-account-fields.js";
import { normalizeProviderId } from "../provider-id.js";
import { setDiscoveredModelMetadata } from "./router-feature-carry.js";
import { getRouterManagementView } from "./router-management-view.js";
import type { RouterModelEffortDefinition } from "./router-provider.types.js";
import { readProviders } from "./store.js";
import type { VirtualAccountModelEffort } from "./virtual-account-adapter.js";

type ProviderConfigInput = Parameters<PiModelRegistry["registerProvider"]>[1];

const ZERO_COST: ModelDefinitionConfig["cost"] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

const DEFAULT_FALLBACK_CONTEXT_WINDOW = 128_000;
const DEFAULT_FALLBACK_MAX_TOKENS = 16_384;
const DEFAULT_VIRTUAL_PROVIDER_BASE_URL = "http://127.0.0.1:8317/v1";

const EFFORT_SUFFIX_RE = /^(?<base>.+?)-(?<effort>minimal|low|medium|high|xhigh|max)$/iu;
const VARIANT_SUFFIX_RE = /^(?<base>.+?)-(?<variant>tiered|thinking)$/iu;

const EFFORT_ORDER: readonly EffortLevel[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

const NON_EFFORT_VARIANT_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  tiered: "Tiered",
};

const MAKER_BY_PREFIX: ReadonlyArray<readonly [prefix: string, maker: string]> = [
  ["claude-", "anthropic"],
  ["gemini-", "google"],
  ["gpt-oss-", "openai"],
  ["gpt-", "openai"],
  ["o1-", "openai"],
  ["o3-", "openai"],
  ["o4-", "openai"],
  ["grok-", "xai"],
  ["kimi-", "kimi"],
];

const EFFORT_CACHE_KEY = Symbol.for("player-one.virtual-account-model-efforts");

function effortCache(): Map<string, Map<string, VirtualAccountModelEffort>> {
  return resolveGlobalMap<string, Map<string, VirtualAccountModelEffort>>(EFFORT_CACHE_KEY);
}

/**
 * Cache adapter-reported per-model effort definitions (e.g. CLIProxyAPI
 * `/v8/management/routing/model-definitions/antigravity`) keyed by provider/channel.
 */
export function setVirtualAccountModelEfforts(
  providerOrChannel: string,
  definitions: Readonly<Record<string, VirtualAccountModelEffort>>,
): void {
  const key = providerOrChannel.trim().toLowerCase();
  if (!key) {
    return;
  }
  const map = new Map<string, VirtualAccountModelEffort>();
  for (const [modelId, def] of Object.entries(definitions)) {
    const id = modelId.trim().toLowerCase();
    if (id) {
      map.set(id, { levels: [...def.levels], zeroAllowed: def.zeroAllowed });
    }
  }
  if (map.size === 0) {
    effortCache().delete(key);
  } else {
    effortCache().set(key, map);
  }
}

/** Look up cached effort definitions for a provider/channel. */
export function getVirtualAccountModelEfforts(
  providerOrChannel: string,
): ReadonlyMap<string, VirtualAccountModelEffort> | undefined {
  return effortCache().get(providerOrChannel.trim().toLowerCase());
}

/** Test isolation only. */
export function clearVirtualAccountModelEffortsForTests(): void {
  effortCache().clear();
}

export type SynthesizedVirtualAccountModel = {
  definition: ModelDefinitionConfig;
  canonicalRef?: string;
  effortCeiling?: EffortLevel;
  effortWithoutOff?: boolean;
  routerEffortLevels?: EffortLevel[];
  variant?: boolean;
  contextWindowKnown: boolean;
  maxTokensKnown: boolean;
  capabilities?: Record<string, ModelCapabilityGrade>;
};

function inferMakerProvider(modelId: string): string | undefined {
  const lower = modelId.trim().toLowerCase();
  return MAKER_BY_PREFIX.find(([prefix]) => lower.startsWith(prefix))?.[1];
}

function findCuratedRow(provider: string, modelId: string): { provider: string; row: CuratedModel } | undefined {
  const normalizedProvider = normalizeProviderId(provider) || provider.trim().toLowerCase();
  const rows = curatedRowsForProvider(normalizedProvider);
  if (rows.length === 0) {
    return undefined;
  }
  const resolvedId = curatedRowIdForSpelling(normalizedProvider, modelId) ?? modelId;
  const target = resolvedId.trim().toLowerCase();
  const match = rows.find((row) => row.id.trim().toLowerCase() === target);
  return match ? { provider: normalizedProvider, row: match } : undefined;
}

function resolveCuratedMakerMatch(
  provider: string,
  modelId: string,
  baseId: string,
): { provider: string; row: CuratedModel } | undefined {
  const candidates: Array<[string, string]> = [];
  const normProvider = normalizeProviderId(provider) || provider.trim().toLowerCase();
  candidates.push([normProvider, modelId]);
  if (baseId !== modelId) {
    candidates.push([normProvider, baseId]);
  }
  const maker = inferMakerProvider(baseId) ?? inferMakerProvider(modelId);
  if (maker && maker !== normProvider) {
    candidates.push([maker, modelId]);
    if (baseId !== modelId) {
      candidates.push([maker, baseId]);
    }
    if (maker === "openai") {
      candidates.push(["openai-codex", modelId]);
      if (baseId !== modelId) {
        candidates.push(["openai-codex", baseId]);
      }
    }
  }
  for (const [candidateProvider, candidateId] of candidates) {
    const found = findCuratedRow(candidateProvider, candidateId);
    if (found) {
      return found;
    }
  }
  return undefined;
}

function highestEffortLevel(levels: readonly EffortLevel[]): EffortLevel | undefined {
  return EFFORT_ORDER.filter((level) => levels.includes(level)).at(-1);
}

function selectSynthesizedApi(params: { provider: string; defaultApi?: ModelApi; curatedApi?: ModelApi }): ModelApi {
  const normProvider = normalizeProviderId(params.provider) || params.provider.trim().toLowerCase();
  // Antigravity never uses Claude's native anthropic-messages wire: Claude-only wire fields are unverified there.
  if (normProvider === "google-antigravity") {
    const candidate = params.defaultApi ?? params.curatedApi ?? "openai-completions";
    return candidate === "anthropic-messages" ? "openai-completions" : candidate;
  }
  return params.defaultApi ?? params.curatedApi ?? "openai-completions";
}

/**
 * Synthesize one `ModelDefinitionConfig` under `<upstreamProvider>/<modelId>` from a virtual account's
 * served model id, enriched with verified maker (`anthropic`/`google`/...) capabilities, context windows,
 * and adapter/Antigravity effort caps.
 */
export function synthesizeVirtualAccountModel(params: {
  provider: string;
  modelId: string;
  wireModelId?: string;
  defaultApi?: ModelApi;
  effortDefinition?: RouterModelEffortDefinition | VirtualAccountModelEffort;
  accountKind?: AccountKind;
}): SynthesizedVirtualAccountModel {
  const id = params.modelId.trim();
  let baseId = id;
  let effortSuffix: EffortLevel | undefined;
  let variantKey: string | undefined;
  const effortMatch = EFFORT_SUFFIX_RE.exec(baseId);
  if (effortMatch?.groups?.base && effortMatch.groups.effort) {
    baseId = effortMatch.groups.base.trim();
    effortSuffix = effortMatch.groups.effort.toLowerCase() as EffortLevel;
  }
  const variantMatch = VARIANT_SUFFIX_RE.exec(baseId);
  if (variantMatch?.groups?.base && variantMatch.groups.variant) {
    baseId = variantMatch.groups.base.trim();
    variantKey = variantMatch.groups.variant.toLowerCase();
  }
  const makerMatch = resolveCuratedMakerMatch(params.provider, id, baseId);
  const makerProvider = makerMatch?.provider ?? inferMakerProvider(baseId);
  const isZeroCostPlan = params.accountKind === "subscription" || params.accountKind === "included";

  let effortCeiling: EffortLevel | undefined = effortSuffix;
  let effortWithoutOff: boolean | undefined =
    (effortSuffix || variantKey) && makerProvider === "google" ? true : undefined;
  let routerEffortLevels: EffortLevel[] | undefined = effortSuffix === "xhigh" ? ["xhigh"] : undefined;
  const variant = variantKey ? true : undefined;

  if (params.effortDefinition) {
    const declared = EFFORT_ORDER.filter((level) => params.effortDefinition!.levels.includes(level));
    effortCeiling = highestEffortLevel(declared);
    effortWithoutOff = params.effortDefinition.zeroAllowed ? undefined : true;
    routerEffortLevels = declared.length > 0 ? declared : routerEffortLevels;
  }

  if (makerMatch) {
    const curatedDef = toModelDefinition(makerMatch.row);
    const variantLabel = variantKey ? NON_EFFORT_VARIANT_DISPLAY_NAMES[variantKey] : undefined;
    const displayName =
      variantLabel && !curatedDef.name.toLowerCase().includes(`(${variantLabel.toLowerCase()})`)
        ? `${curatedDef.name} (${variantLabel})`
        : curatedDef.name;
    const api = selectSynthesizedApi({
      provider: params.provider,
      defaultApi: params.defaultApi,
      curatedApi: curatedDef.api,
    });
    const capabilities = curatedDef.capabilities ? { ...curatedDef.capabilities } : undefined;
    const definition: ModelDefinitionConfig = {
      id,
      name: displayName,
      api,
      reasoning: curatedDef.reasoning ?? false,
      input: curatedDef.input ? [...curatedDef.input] : ["text"],
      cost: isZeroCostPlan || !curatedDef.cost ? { ...ZERO_COST } : { ...curatedDef.cost },
      contextWindow: curatedDef.contextWindow ?? DEFAULT_FALLBACK_CONTEXT_WINDOW,
      maxTokens: curatedDef.maxTokens ?? DEFAULT_FALLBACK_MAX_TOKENS, // secret-scan-ok: model output token limit field
      ...(curatedDef.compat ? { compat: { ...curatedDef.compat } } : {}),
      ...(capabilities ? { capabilities } : {}),
      ...(curatedDef.releasedAt ? { releasedAt: curatedDef.releasedAt } : {}),
      ...(curatedDef.tagline ? { tagline: curatedDef.tagline } : {}),
      ...(curatedDef.description ? { description: curatedDef.description } : {}),
    };
    return {
      definition,
      canonicalRef: `${makerMatch.provider}/${makerMatch.row.id}`,
      ...(effortCeiling ? { effortCeiling } : {}),
      ...(effortWithoutOff ? { effortWithoutOff } : {}),
      ...(routerEffortLevels ? { routerEffortLevels } : {}),
      ...(variant ? { variant } : {}),
      contextWindowKnown: curatedDef.contextWindow !== undefined,
      maxTokensKnown: curatedDef.maxTokens !== undefined,
      ...(capabilities ? { capabilities } : {}),
    };
  }

  const api = selectSynthesizedApi({
    provider: params.provider,
    defaultApi: params.defaultApi,
  });
  return {
    definition: {
      id,
      name: id,
      api,
      reasoning: false,
      input: ["text"],
      cost: { ...ZERO_COST },
      contextWindow: DEFAULT_FALLBACK_CONTEXT_WINDOW,
      maxTokens: DEFAULT_FALLBACK_MAX_TOKENS, // secret-scan-ok: model output token limit field
    },
    ...(effortCeiling ? { effortCeiling } : {}),
    ...(effortWithoutOff ? { effortWithoutOff } : {}),
    ...(routerEffortLevels ? { routerEffortLevels } : {}),
    ...(variant ? { variant } : {}),
    contextWindowKnown: false,
    maxTokensKnown: false,
  };
}

function lookupEffortDefinition(params: {
  provider: string;
  modelId: string;
  wireModelId?: string;
  connectionProviderId?: string;
  explicitEfforts?: Readonly<Record<string, VirtualAccountModelEffort | RouterModelEffortDefinition>>;
}): VirtualAccountModelEffort | RouterModelEffortDefinition | undefined {
  const keys = [params.wireModelId, params.modelId]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map((value) => value.trim().toLowerCase());

  if (params.explicitEfforts) {
    for (const key of keys) {
      for (const [entryId, def] of Object.entries(params.explicitEfforts)) {
        if (entryId.trim().toLowerCase() === key) {
          return def;
        }
      }
    }
  }

  const normProvider = normalizeProviderId(params.provider) || params.provider.trim().toLowerCase();
  const channelKeys = normProvider === "google-antigravity" ? ["google-antigravity", "antigravity"] : [normProvider];
  for (const channel of channelKeys) {
    const cached = getVirtualAccountModelEfforts(channel);
    if (!cached) {
      continue;
    }
    for (const key of keys) {
      const hit = cached.get(key);
      if (hit) {
        return hit;
      }
    }
  }

  if (params.connectionProviderId) {
    const view = getRouterManagementView(params.connectionProviderId);
    const defs =
      normProvider === "google-antigravity"
        ? view?.modelDefinitions?.antigravity
        : view?.modelDefinitions?.[normProvider];
    if (defs) {
      for (const key of keys) {
        const hit = defs.find((entry) => entry.id.trim().toLowerCase() === key);
        if (hit) {
          return { levels: hit.levels, zeroAllowed: hit.zeroAllowed };
        }
      }
    }
  }

  return undefined;
}

/**
 * Synthesize `ModelDefinitionConfig` rows for all unique `servedModels` across a set of virtual accounts
 * belonging to one upstream provider.
 */
export function synthesizeVirtualAccountProviderModels(params: {
  provider: string;
  accounts: readonly VirtualAccountCredential[];
  defaultApi?: ModelApi;
  effortDefinitions?: Readonly<Record<string, VirtualAccountModelEffort | RouterModelEffortDefinition>>;
}): SynthesizedVirtualAccountModel[] {
  const seen = new Set<string>();
  const out: SynthesizedVirtualAccountModel[] = [];
  for (const account of params.accounts) {
    const connectionProviderId = account.via.connectionProfileId.split(":")[0]?.trim() || account.via.adapter;
    for (const rawId of account.servedModels) {
      const modelId = rawId.trim();
      const key = modelId.toLowerCase();
      if (!modelId || seen.has(key)) {
        continue;
      }
      seen.add(key);
      const wireModelId = account.wireModelIds?.[modelId];
      const effortDefinition = lookupEffortDefinition({
        provider: params.provider,
        modelId,
        wireModelId,
        connectionProviderId,
        explicitEfforts: params.effortDefinitions,
      });
      out.push(
        synthesizeVirtualAccountModel({
          provider: params.provider,
          modelId,
          wireModelId,
          defaultApi: params.defaultApi,
          effortDefinition,
          accountKind: account.accountKind,
        }),
      );
    }
  }
  return out;
}

function resolveConnectionBaseUrl(accounts: readonly VirtualAccountCredential[]): string {
  try {
    const providers = readProviders();
    for (const account of accounts) {
      const connProvider = (account.via.connectionProfileId.split(":")[0] ?? account.via.adapter).trim().toLowerCase();
      const match = providers.find((entry) => entry.id.trim().toLowerCase() === connProvider);
      if (match?.baseUrl?.trim()) {
        return match.baseUrl.trim();
      }
    }
  } catch {
    // Fail-open to default loopback router URL when providers DB is absent (e.g. isolated unit tests).
  }
  return DEFAULT_VIRTUAL_PROVIDER_BASE_URL;
}

/**
 * Register synthesized virtual-account models (such as `google-antigravity/<id>` where the curated catalogue
 * holds `"models": []`) into a per-run `ModelRegistry` so `resolveModel("<upstreamProvider>", "<id>")` resolves
 * natively. Preserves any already-registered models on providers that also have curated rows.
 */
export function registerVirtualAccountProviders(
  registry: Pick<PiModelRegistry, "registerProvider" | "getAll">,
  store: AuthProfileStore,
  options?: {
    effortDefinitionsByProvider?: Readonly<Record<string, Readonly<Record<string, VirtualAccountModelEffort>>>>;
  },
): void {
  const byProvider = new Map<string, VirtualAccountCredential[]>();
  for (const credential of Object.values(store.profiles)) {
    if (!isVirtualAccountCredential(credential) || credential.servedModels.length === 0) {
      continue;
    }
    const provider = normalizeProviderId(credential.provider) || credential.provider.trim().toLowerCase();
    if (!provider) {
      continue;
    }
    const list = byProvider.get(provider) ?? [];
    list.push(credential);
    byProvider.set(provider, list);
  }
  if (byProvider.size === 0) {
    return;
  }

  const existingAll = registry.getAll();
  for (const [provider, accounts] of byProvider) {
    try {
      const existingForProvider = existingAll.filter(
        (model) => (normalizeProviderId(model.provider) || model.provider.trim().toLowerCase()) === provider,
      );
      const existingIds = new Set(existingForProvider.map((model) => model.id.trim().toLowerCase()));
      const synthesized = synthesizeVirtualAccountProviderModels({
        provider,
        accounts,
        effortDefinitions: options?.effortDefinitionsByProvider?.[provider],
      }).filter((entry) => !existingIds.has(entry.definition.id.trim().toLowerCase()));

      if (synthesized.length === 0) {
        continue;
      }

      for (const entry of synthesized) {
        setDiscoveredModelMetadata(provider, entry.definition.id, {
          ...(entry.canonicalRef ? { canonicalRef: entry.canonicalRef } : {}),
          ...(entry.effortCeiling ? { effortCeiling: entry.effortCeiling } : {}),
          ...(entry.effortWithoutOff ? { effortWithoutOff: entry.effortWithoutOff } : {}),
          ...(entry.routerEffortLevels?.length ? { routerEffortLevels: entry.routerEffortLevels } : {}),
          ...(entry.variant ? { variant: entry.variant } : {}),
          ...(entry.capabilities ? { capabilities: entry.capabilities } : {}),
          contextWindowKnown: entry.contextWindowKnown,
          maxTokensKnown: entry.maxTokensKnown,
        });
      }

      const baseUrl = existingForProvider[0]?.baseUrl || resolveConnectionBaseUrl(accounts);
      const defaultApi =
        (existingForProvider[0]?.api as ModelApi | undefined) ?? synthesized[0]?.definition.api ?? "openai-completions";

      const preservedModels = existingForProvider.map((model) => ({
        id: model.id,
        name: model.name,
        api: model.api,
        ...(model.baseUrl ? { baseUrl: model.baseUrl } : {}),
        reasoning: model.reasoning,
        input: [...model.input],
        cost: { ...model.cost },
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens, // secret-scan-ok: model output token limit field
        ...(model.compat ? { compat: model.compat } : {}),
        ...(model.headers ? { headers: model.headers } : {}),
      }));

      const addedModels = synthesized.map(({ definition }) => ({
        id: definition.id,
        name: definition.name,
        api: definition.api as ProviderConfigInput["api"],
        reasoning: definition.reasoning,
        input: definition.input,
        cost: definition.cost,
        contextWindow: definition.contextWindow,
        maxTokens: definition.maxTokens, // secret-scan-ok: model output token limit field
        ...(definition.compat ? { compat: definition.compat } : {}),
      }));

      registry.registerProvider(provider, {
        baseUrl,
        api: defaultApi as ProviderConfigInput["api"],
        apiKey: INERT_REGISTRATION_API_KEY,
        models: [...preservedModels, ...addedModels] as NonNullable<ProviderConfigInput["models"]>,
      });
    } catch (err) {
      console.error(
        `[virtual-account-registry] failed to register ${provider}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
