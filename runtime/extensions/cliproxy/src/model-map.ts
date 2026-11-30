import { lstatSync, readFileSync } from "node:fs";
import type { ModelApi, ModelDefinitionConfig } from "player-one/plugin-sdk/provider-models";
import {
  exportCliProxyModelAliases,
  operatorRouterModelMapPath,
  parseRouterModelMapConfig,
  resolveRouterModelMapping,
  splitCanonicalRef,
  stripRouterThinkingSuffix,
  type EnrichedRouterModel,
  type ProviderEnrichDiscoveredModelsContext,
  type RouterCapabilityReport,
  type RouterCatalogueLookup,
  type RouterCostMode,
  type RouterModelBilling,
  type RouterModelMapConfig,
  type RouterModelMapEntry,
} from "player-one/plugin-sdk/router-provider";
import defaultModelMapJson from "../model-map.json" with { type: "json" };
import { createCuratedRouterCatalogueLookup } from "./catalogue-lookup.js";
import { readCliProxyModelPrefix, readCliProxyUpstreamChannel } from "./upstreams.js";
import { buildCliProxyWireBaseUrls } from "./wires.js";

export type CliProxyCostModeInput = RouterCostMode | "plan";

export type CliProxyInstanceConfig = {
  baseUrl?: string;
  costMode?: CliProxyCostModeInput;
  billingLabel?: string;
  costOverrides?: Record<string, ModelDefinitionConfig["cost"]>;
};

export type CliProxyPluginConfig = {
  baseUrl?: string;
  costMode?: CliProxyCostModeInput;
  billingLabel?: string;
  instances?: Record<string, CliProxyInstanceConfig>;
};

export type CliProxyOperatorModelMap = {
  config: RouterModelMapConfig;
  defaultCostMode?: CliProxyCostModeInput;
  billingLabel?: string;
  /** Per-model overrides that may target unmapped models (without a canonicalRef). */
  unmappedOverrides: ReadonlyMap<
    string,
    {
      wire?: ModelApi;
      costMode?: CliProxyCostModeInput;
      costOverride?: ModelDefinitionConfig["cost"];
      billing?: RouterModelBilling;
    }
  >;
};

const ZERO_COST: ModelDefinitionConfig["cost"] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

const DEFAULT_PLAN_BILLING_LABEL = "In your plan";

const ALLOWED_COST_MODES = new Set<string>(["unknown", "canonical", "plan", "zero", "override"]);
const ALLOWED_BILLING_MODES = new Set<string>(["plan", "per-token", "free", "included"]);
const CLIPROXY_SUPPORTED_WIRES = new Set<ModelApi>([
  "anthropic-messages",
  "openai-responses",
  "openai-completions",
  "google-generative-ai",
]);

function getOwnRecordValue<V>(record: Readonly<Record<string, V>> | undefined, key: string): V | undefined {
  if (!record || !Object.hasOwn(record, key)) {
    return undefined;
  }
  return record[key];
}

function parseCliProxyWire(raw: unknown): ModelApi | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  return CLIPROXY_SUPPORTED_WIRES.has(trimmed as ModelApi) ? (trimmed as ModelApi) : undefined;
}

const BUNDLED_DEFAULT_MODEL_MAP: RouterModelMapConfig = parseRouterModelMapConfig(defaultModelMapJson) ?? {
  version: 1,
  entries: [],
};

export function getBundledCliProxyModelMap(): RouterModelMapConfig {
  return BUNDLED_DEFAULT_MODEL_MAP;
}

function parseCostObject(raw: unknown): ModelDefinitionConfig["cost"] | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const fields = [obj.input, obj.output, obj.cacheRead, obj.cacheWrite];
  if (!fields.every((value) => typeof value === "number" && Number.isFinite(value) && value >= 0)) {
    return undefined;
  }
  return {
    input: obj.input as number,
    output: obj.output as number,
    cacheRead: obj.cacheRead as number,
    cacheWrite: obj.cacheWrite as number,
  };
}

function parseCostModeInput(raw: unknown): CliProxyCostModeInput | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  return ALLOWED_COST_MODES.has(normalized) ? (normalized as CliProxyCostModeInput) : undefined;
}

function parseBilling(raw: unknown): RouterModelBilling | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.mode !== "string" || !ALLOWED_BILLING_MODES.has(obj.mode)) {
    return undefined;
  }
  const label = typeof obj.label === "string" && obj.label.trim() ? obj.label.trim() : undefined;
  return {
    mode: obj.mode as RouterModelBilling["mode"],
    ...(label ? { label } : {}),
  };
}

function normalizeEntryCostMode(
  mode: CliProxyCostModeInput | undefined,
  billing: RouterModelBilling | undefined,
  defaultBillingLabel?: string,
): { costMode?: RouterCostMode; billing?: RouterModelBilling } {
  if (mode === "plan") {
    return {
      costMode: "zero",
      billing: billing ?? { mode: "plan", label: defaultBillingLabel ?? DEFAULT_PLAN_BILLING_LABEL },
    };
  }
  return {
    ...(mode ? { costMode: mode } : {}),
    ...(billing ? { billing } : {}),
  };
}

/**
 * Parses an operator's CLIProxyAPI model-map override JSON at the disk boundary,
 * preserving Step 1's strict schema plus CLIProxyAPI's `"plan"` cost-mode alias,
 * `billing` metadata, optional top-level `defaultCostMode`, and unmapped overrides.
 */
export function parseCliProxyOperatorModelMap(raw: unknown): CliProxyOperatorModelMap | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1 || !Array.isArray(obj.entries)) {
    return undefined;
  }
  const defaultCostMode = parseCostModeInput(obj.defaultCostMode);
  const billingLabel =
    typeof obj.billingLabel === "string" && obj.billingLabel.trim() ? obj.billingLabel.trim() : undefined;

  const baseParsed = parseRouterModelMapConfig({
    version: 1,
    ...(obj.matchers ? { matchers: obj.matchers } : {}),
    entries: [],
  });
  if (!baseParsed) {
    return undefined;
  }

  const entries: RouterModelMapEntry[] = [];
  const unmappedOverrides = new Map<
    string,
    {
      wire?: ModelApi;
      costMode?: CliProxyCostModeInput;
      costOverride?: ModelDefinitionConfig["cost"];
      billing?: RouterModelBilling;
    }
  >();

  for (const item of obj.entries) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const row = item as Record<string, unknown>;
    const routerId = typeof row.routerId === "string" ? row.routerId.trim() : "";
    if (!routerId) {
      continue;
    }
    const canonical = typeof row.canonical === "string" ? row.canonical.trim() : "";
    const wire = parseCliProxyWire(row.wire);
    const rawCostMode = parseCostModeInput(row.costMode);
    const costOverride = parseCostObject(row.costOverride);
    const rawBilling = parseBilling(row.billing);
    const normalizedCost = normalizeEntryCostMode(rawCostMode, rawBilling, billingLabel);

    if (canonical) {
      entries.push({
        routerId,
        canonical,
        ...(wire ? { wire } : {}),
        ...(normalizedCost.costMode ? { costMode: normalizedCost.costMode } : {}),
        ...(costOverride ? { costOverride } : {}),
        ...(normalizedCost.billing ? { billing: normalizedCost.billing } : {}),
      });
    } else if (wire || rawCostMode || costOverride || rawBilling) {
      unmappedOverrides.set(routerId.toLowerCase(), {
        ...(wire ? { wire } : {}),
        ...(rawCostMode ? { costMode: rawCostMode } : {}),
        ...(costOverride ? { costOverride } : {}),
        ...(rawBilling ? { billing: rawBilling } : {}),
      });
    }
  }

  return {
    config: {
      ...baseParsed,
      entries,
    },
    ...(defaultCostMode ? { defaultCostMode } : {}),
    ...(billingLabel ? { billingLabel } : {}),
    unmappedOverrides,
  };
}

const MAX_OPERATOR_MODEL_MAP_BYTES = 256 * 1024;

/**
 * Reads `$PLAYER_ONE_STATE_DIR/router-model-maps/<providerId>.json`, refusing
 * unsafe provider ids (path traversal), symlinks, and oversized files.
 */
export function loadCliProxyOperatorModelMap(
  providerId: string,
  stateDir?: string,
): CliProxyOperatorModelMap | undefined {
  const filePath = operatorRouterModelMapPath(providerId, stateDir);
  if (!filePath) {
    return undefined;
  }
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_OPERATOR_MODEL_MAP_BYTES) {
      return undefined;
    }
    const text = readFileSync(filePath, "utf8");
    return parseCliProxyOperatorModelMap(JSON.parse(text));
  } catch {
    return undefined;
  }
}

export function parseCliProxyPluginConfig(raw: unknown): CliProxyPluginConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  const baseUrl = typeof obj.baseUrl === "string" && obj.baseUrl.trim() ? obj.baseUrl.trim() : undefined;
  const costMode = parseCostModeInput(obj.costMode);
  const billingLabel =
    typeof obj.billingLabel === "string" && obj.billingLabel.trim() ? obj.billingLabel.trim() : undefined;

  let instances: Record<string, CliProxyInstanceConfig> | undefined;
  if (obj.instances && typeof obj.instances === "object" && !Array.isArray(obj.instances)) {
    const parsedInstances = Object.create(null) as Record<string, CliProxyInstanceConfig>;
    for (const [rawId, rawInst] of Object.entries(obj.instances as Record<string, unknown>)) {
      const id = rawId.trim().toLowerCase();
      if (!id || !rawInst || typeof rawInst !== "object" || Array.isArray(rawInst)) {
        continue;
      }
      const inst = rawInst as Record<string, unknown>;
      const instBaseUrl = typeof inst.baseUrl === "string" && inst.baseUrl.trim() ? inst.baseUrl.trim() : undefined;
      const instCostMode = parseCostModeInput(inst.costMode);
      const instBillingLabel =
        typeof inst.billingLabel === "string" && inst.billingLabel.trim() ? inst.billingLabel.trim() : undefined;
      let costOverrides: Record<string, ModelDefinitionConfig["cost"]> | undefined;
      if (inst.costOverrides && typeof inst.costOverrides === "object" && !Array.isArray(inst.costOverrides)) {
        const parsedOverrides = Object.create(null) as Record<string, ModelDefinitionConfig["cost"]>;
        for (const [modelId, rawCost] of Object.entries(inst.costOverrides as Record<string, unknown>)) {
          const parsedCost = parseCostObject(rawCost);
          const normalizedModelId = modelId.trim().toLowerCase();
          if (normalizedModelId && parsedCost) {
            parsedOverrides[normalizedModelId] = parsedCost;
          }
        }
        if (Object.keys(parsedOverrides).length > 0) {
          costOverrides = parsedOverrides;
        }
      }
      parsedInstances[id] = {
        ...(instBaseUrl ? { baseUrl: instBaseUrl } : {}),
        ...(instCostMode ? { costMode: instCostMode } : {}),
        ...(instBillingLabel ? { billingLabel: instBillingLabel } : {}),
        ...(costOverrides ? { costOverrides } : {}),
      };
    }
    if (Object.keys(parsedInstances).length > 0) {
      instances = parsedInstances;
    }
  }

  return {
    ...(baseUrl ? { baseUrl } : {}),
    ...(costMode ? { costMode } : {}),
    ...(billingLabel ? { billingLabel } : {}),
    ...(instances ? { instances } : {}),
  };
}

function resolveInstanceConfig(
  pluginConfig: CliProxyPluginConfig | undefined,
  providerId: string,
): CliProxyInstanceConfig | undefined {
  if (!pluginConfig) {
    return undefined;
  }
  const normalized = providerId.trim().toLowerCase();
  const specific = getOwnRecordValue(pluginConfig.instances, normalized);
  if (!specific && !pluginConfig.costMode && !pluginConfig.billingLabel && !pluginConfig.baseUrl) {
    return undefined;
  }
  return {
    baseUrl: specific?.baseUrl ?? pluginConfig.baseUrl,
    costMode: specific?.costMode ?? pluginConfig.costMode,
    billingLabel: specific?.billingLabel ?? pluginConfig.billingLabel,
    ...(specific?.costOverrides ? { costOverrides: specific.costOverrides } : {}),
  };
}

function resolveEffectiveWire(params: {
  chosenApi: ModelApi | string;
  operatorPinnedWire?: ModelApi;
  wireBaseUrls: Partial<Record<ModelApi, string>>;
  routerCapabilities?: RouterCapabilityReport;
}): { api: ModelApi; baseUrl?: string } {
  const { chosenApi, operatorPinnedWire, wireBaseUrls, routerCapabilities } = params;
  const fallbackApi: ModelApi = "openai-completions";
  const fallbackBase = getOwnRecordValue(wireBaseUrls, fallbackApi);
  const validatedChosenApi = parseCliProxyWire(chosenApi);

  if (!validatedChosenApi) {
    return { api: fallbackApi, ...(fallbackBase ? { baseUrl: fallbackBase } : {}) };
  }

  if (validatedChosenApi === "google-generative-ai") {
    const geminiStatus = getOwnRecordValue(routerCapabilities?.wires, "google-generative-ai");
    const geminiBase = getOwnRecordValue(wireBaseUrls, "google-generative-ai");
    const allowNativeGemini =
      geminiStatus === "verified" || (operatorPinnedWire === "google-generative-ai" && geminiStatus !== "dropped");
    if (!allowNativeGemini || !geminiBase) {
      return { api: fallbackApi, ...(fallbackBase ? { baseUrl: fallbackBase } : {}) };
    }
    return { api: "google-generative-ai", baseUrl: geminiBase };
  }

  if (validatedChosenApi === "anthropic-messages") {
    const anthropicDropped =
      routerCapabilities?.nativeAnthropicWire === "dropped" ||
      getOwnRecordValue(routerCapabilities?.wires, "anthropic-messages") === "dropped";
    const anthropicBase = getOwnRecordValue(wireBaseUrls, "anthropic-messages");
    if (anthropicDropped || !anthropicBase) {
      return { api: fallbackApi, ...(fallbackBase ? { baseUrl: fallbackBase } : {}) };
    }
    return { api: "anthropic-messages", baseUrl: anthropicBase };
  }

  if (validatedChosenApi === "openai-responses") {
    const responsesDropped = getOwnRecordValue(routerCapabilities?.wires, "openai-responses") === "dropped";
    const responsesBase = getOwnRecordValue(wireBaseUrls, "openai-responses");
    if (responsesDropped || !responsesBase) {
      return { api: fallbackApi, ...(fallbackBase ? { baseUrl: fallbackBase } : {}) };
    }
    return { api: "openai-responses", baseUrl: responsesBase };
  }

  const chosenBase = getOwnRecordValue(wireBaseUrls, validatedChosenApi) ?? fallbackBase;
  return { api: validatedChosenApi, ...(chosenBase ? { baseUrl: chosenBase } : {}) };
}

/**
 * An upstream channel's own id keeps the maker's identity but says which
 * channel serves it, stops its effort where the channel does, and never takes
 * Claude's native wire: the channel's handling of Claude-only fields (1 h
 * cache) is unverified, so it goes on the router's OpenAI wire.
 *
 * Its name (B-4): a variant (`-tiered`) always says so after the maker's name.
 * A ceiling id (`-high`) takes the router's own name when the router gives one
 * that extends the maker's ("Claude Opus 5.5 (High)"); else, when the bare id is
 * listed too, the suffix's ("(High)"), so the two never read the same. A ceiling
 * id with no bare id beside it keeps the maker's name ("Gemini 4 Argon"), as the
 * router itself names it.
 */
function applyUpstreamChannel(
  mapped: EnrichedRouterModel,
  channel: NonNullable<ReturnType<typeof readCliProxyUpstreamChannel>>,
  naming: { routerName?: string; bareListed: boolean },
): EnrichedRouterModel {
  const matched = Boolean(mapped.canonicalRef);
  const routerName =
    naming.routerName && naming.routerName !== mapped.name && naming.routerName.startsWith(`${mapped.name} `)
      ? naming.routerName
      : undefined;
  const name = !matched
    ? undefined
    : channel.variantName
      ? `${mapped.name} (${channel.variantName})`
      : (routerName ??
        (channel.ceilingName && naming.bareListed ? `${mapped.name} (${channel.ceilingName})` : undefined));
  return {
    ...mapped,
    ...(matched && channel.effortCeiling ? { effortCeiling: channel.effortCeiling } : {}),
    ...(matched && channel.withoutOff ? { effortWithoutOff: true } : {}),
    ...(name ? { name } : {}),
    ...(mapped.api === "anthropic-messages" ? { api: "openai-completions" as const } : {}),
  };
}

const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * The router's own effort definition for an id only one channel serves (B-4, read with the management key): its top
 * level is the ceiling and Off goes where a zero budget doesn't run. It replaces what the channel suffix suggested,
 * and only cuts a matched row's canonical ladder.
 */
function applyRouterEffort(
  mapped: EnrichedRouterModel,
  definition: NonNullable<ProviderEnrichDiscoveredModelsContext["routerEffort"]>[string] | undefined,
): EnrichedRouterModel {
  if (!definition || !mapped.canonicalRef) {
    return mapped;
  }
  const top = EFFORT_ORDER.filter((level) => definition.levels.includes(level)).at(-1);
  const rest: EnrichedRouterModel = { ...mapped };
  delete rest.effortCeiling;
  delete rest.effortWithoutOff;
  return {
    ...rest,
    ...(top ? { effortCeiling: top } : {}),
    ...(definition.zeroAllowed ? {} : { effortWithoutOff: true }),
  };
}

function applyPostureCost(params: {
  enriched: EnrichedRouterModel;
  rawHasCost: boolean;
  entryHasExplicitCostMode: boolean;
  fallbackCostMode?: CliProxyCostModeInput;
  fallbackBillingLabel?: string;
  explicitCostOverride?: ModelDefinitionConfig["cost"];
  explicitBilling?: RouterModelBilling;
  catalogLookup: RouterCatalogueLookup;
}): EnrichedRouterModel {
  const {
    enriched,
    rawHasCost,
    entryHasExplicitCostMode,
    fallbackCostMode,
    fallbackBillingLabel,
    explicitCostOverride,
    explicitBilling,
    catalogLookup,
  } = params;

  if (entryHasExplicitCostMode) {
    return enriched;
  }

  if (explicitCostOverride) {
    return {
      ...enriched,
      cost: explicitCostOverride,
      costUnknown: false,
      costMode: "override",
      ...(explicitBilling ? { billing: explicitBilling } : {}),
    };
  }

  if (rawHasCost && enriched.costUnknown === false) {
    return explicitBilling ? { ...enriched, billing: explicitBilling } : enriched;
  }

  if (!fallbackCostMode || fallbackCostMode === "unknown") {
    return explicitBilling ? { ...enriched, billing: explicitBilling } : enriched;
  }

  if (fallbackCostMode === "plan") {
    return {
      ...enriched,
      cost: { ...ZERO_COST },
      costUnknown: false,
      costMode: "zero",
      billing: explicitBilling ??
        enriched.billing ?? {
          mode: "plan",
          label: fallbackBillingLabel ?? DEFAULT_PLAN_BILLING_LABEL,
        },
    };
  }

  if (fallbackCostMode === "zero") {
    return {
      ...enriched,
      cost: { ...ZERO_COST },
      costUnknown: false,
      costMode: "zero",
      ...(explicitBilling ? { billing: explicitBilling } : {}),
    };
  }

  if (fallbackCostMode === "canonical" && enriched.canonicalRef) {
    const parts = splitCanonicalRef(enriched.canonicalRef);
    const canonicalRow = parts
      ? catalogLookup.findRow(parts.provider, parts.modelId, { followSupersession: false })
      : undefined;
    if (canonicalRow?.cost) {
      return {
        ...enriched,
        cost: { ...canonicalRow.cost },
        costUnknown: false,
        costMode: "canonical",
        ...(explicitBilling ? { billing: explicitBilling } : {}),
      };
    }
  }

  // Unknown cost stays explicitly unknown (never fabricated as $0.00).
  return {
    ...enriched,
    cost: { ...ZERO_COST },
    costUnknown: true,
    costMode: "unknown",
    ...(explicitBilling ? { billing: explicitBilling } : {}),
  };
}

/**
 * Enriches raw `/v1/models` entries discovered from a CLIProxyAPI instance using
 * Step 1's `resolveRouterModelMapping`, the bundled `model-map.json`, any
 * operator override in `$PLAYER_ONE_STATE_DIR/router-model-maps/<providerId>.json`,
 * optional instance config posture, and live wire-capability fallback.
 */
export function enrichCliProxyDiscoveredModels(
  ctx: ProviderEnrichDiscoveredModelsContext,
  opts?: {
    pluginConfig?: CliProxyPluginConfig;
    defaultMap?: RouterModelMapConfig;
    operatorMap?: CliProxyOperatorModelMap;
    catalogLookup?: RouterCatalogueLookup;
    stateDir?: string;
  },
): EnrichedRouterModel[] {
  const wireBaseUrls = ctx.wireBaseUrls ?? buildCliProxyWireBaseUrls(ctx.baseUrl);
  const defaultMap = opts?.defaultMap ?? BUNDLED_DEFAULT_MODEL_MAP;
  const operatorMap = opts?.operatorMap ?? loadCliProxyOperatorModelMap(ctx.provider, opts?.stateDir);
  const instanceConfig = resolveInstanceConfig(opts?.pluginConfig, ctx.provider);
  const catalogLookup = opts?.catalogLookup ?? createCuratedRouterCatalogueLookup();

  const operatorEntriesById = new Map<string, RouterModelMapEntry>();
  for (const entry of operatorMap?.config.entries ?? []) {
    operatorEntriesById.set(entry.routerId.trim().toLowerCase(), entry);
  }

  const listedIds = new Set(ctx.models.map((raw) => raw.id.trim().toLowerCase()));

  return ctx.models.map((rawModel) => {
    const safeDefaultApi = parseCliProxyWire(ctx.defaultApi) ?? "openai-completions";
    const mapOne = (raw: typeof rawModel) => {
      const reading = readCliProxyUpstreamChannel(raw);
      return {
        reading,
        mapped: resolveRouterModelMapping({
          rawModel: raw,
          defaultApi: safeDefaultApi,
          wireBaseUrls,
          defaultMap,
          operatorOverride: operatorMap?.config,
          catalogLookup,
          routerCapabilities: ctx.routerCapabilities,
          ...(reading?.identityHint ? { identityHint: reading.identityHint } : {}),
        }),
      };
    };
    // A prefixed id (`team-a/claude-opus-5-5`) is its own ref, sent as listed; it is matched by the id after its
    // prefix, and its name says the prefix, so it never reads as the unprefixed row in the same plan's group.
    const prefixed = readCliProxyModelPrefix(rawModel.id);
    let { reading: channel, mapped: mappedRaw } = mapOne(rawModel);
    if (prefixed && !mappedRaw.canonicalRef) {
      const viaBase = mapOne({ ...rawModel, id: prefixed.baseId });
      if (viaBase.mapped.canonicalRef) {
        channel = viaBase.reading;
        mappedRaw = { ...viaBase.mapped, id: mappedRaw.id };
      }
    }
    const routerName = ctx.routerNames?.[rawModel.id];
    const bareId = readCliProxyUpstreamChannel(rawModel)?.baseId;
    const withChannel = channel
      ? applyUpstreamChannel(mappedRaw, channel, {
          ...(routerName ? { routerName } : {}),
          bareListed: Boolean(bareId && listedIds.has(bareId.toLowerCase())),
        })
      : mappedRaw;
    const withEffort = applyRouterEffort(withChannel, ctx.routerEffort?.[rawModel.id]);
    // A row the catalogue doesn't know takes the router's own name for it (core checked it fits the id), else its id.
    const named = !withEffort.canonicalRef && routerName ? { ...withEffort, name: routerName } : withEffort;
    const mapped =
      prefixed && named.name !== rawModel.id ? { ...named, name: `${named.name} (${prefixed.prefix})` } : named;

    const key = rawModel.id.trim().toLowerCase();
    const baseKey = stripRouterThinkingSuffix(rawModel.id).baseId.toLowerCase();
    const matchedOpEntry = operatorEntriesById.get(key) ?? operatorEntriesById.get(baseKey);
    const unmappedOp = matchedOpEntry
      ? undefined
      : (operatorMap?.unmappedOverrides.get(key) ?? operatorMap?.unmappedOverrides.get(baseKey));
    const operatorPinnedWire = parseCliProxyWire(matchedOpEntry?.wire ?? unmappedOp?.wire);
    // An upstream channel's own id never takes Claude's native wire, whatever an
    // operator map pins: the channel's handling of Claude-only fields is
    // unverified, so the rule is applied last, after the operator's choice.
    const pickedApi = operatorPinnedWire ?? parseCliProxyWire(mapped.api) ?? safeDefaultApi;
    const chosenApi = channel && pickedApi === "anthropic-messages" ? "openai-completions" : pickedApi;

    const resolvedWire = resolveEffectiveWire({
      chosenApi,
      operatorPinnedWire,
      wireBaseUrls,
      routerCapabilities: ctx.routerCapabilities,
    });

    const withWire: EnrichedRouterModel = {
      ...mapped,
      api: resolvedWire.api,
      ...(resolvedWire.baseUrl ? { baseUrl: resolvedWire.baseUrl } : {}),
      ...(unmappedOp ? { mappingStatus: "override" } : {}),
    };

    const instanceCostOverride =
      getOwnRecordValue(instanceConfig?.costOverrides, key) ??
      getOwnRecordValue(instanceConfig?.costOverrides, baseKey);
    const effectiveCostMode = unmappedOp?.costMode ?? operatorMap?.defaultCostMode ?? instanceConfig?.costMode;
    const effectiveBillingLabel = operatorMap?.billingLabel ?? instanceConfig?.billingLabel;
    const effectiveCostOverride = unmappedOp?.costOverride ?? instanceCostOverride;
    const effectiveBilling = unmappedOp?.billing;

    return applyPostureCost({
      enriched: withWire,
      rawHasCost: Boolean(rawModel.cost),
      entryHasExplicitCostMode: Boolean(matchedOpEntry?.costMode),
      fallbackCostMode: effectiveCostMode,
      fallbackBillingLabel: effectiveBillingLabel,
      explicitCostOverride: effectiveCostOverride,
      explicitBilling: effectiveBilling,
      catalogLookup,
    });
  });
}

/**
 * Reverse CLIProxyAPI `oauth-model-alias` YAML generator built on Step 1's
 * `exportCliProxyModelAliases`. Aligns custom or vendor-specific router ids to
 * Arc's canonical model ids in one copy-pasteable config block.
 */
export function generateCliProxyModelAliasesYaml(params: {
  entries?: readonly Pick<RouterModelMapEntry, "routerId" | "canonical">[];
  enrichedModels?: readonly Pick<EnrichedRouterModel, "id" | "canonicalRef">[];
  includeIdentity?: boolean;
}): string {
  const includeIdentity = params.includeIdentity === true;
  const collected: Array<{ routerId: string; canonical: string }> = [];
  const seen = new Set<string>();

  const add = (routerId: string, canonical: string | undefined) => {
    const trimmedId = routerId.trim();
    const trimmedCanonical = canonical?.trim();
    if (!trimmedId || !trimmedCanonical) {
      return;
    }
    const parsed = splitCanonicalRef(trimmedCanonical);
    if (!parsed) {
      return;
    }
    if (!includeIdentity && trimmedId.toLowerCase() === parsed.modelId.toLowerCase()) {
      return;
    }
    const dedupeKey = `${parsed.provider}::${trimmedId.toLowerCase()}::${parsed.modelId.toLowerCase()}`;
    if (seen.has(dedupeKey)) {
      return;
    }
    seen.add(dedupeKey);
    collected.push({ routerId: trimmedId, canonical: `${parsed.provider}/${parsed.modelId}` });
  };

  for (const entry of params.entries ?? []) {
    add(entry.routerId, entry.canonical);
  }
  for (const model of params.enrichedModels ?? []) {
    add(model.id, model.canonicalRef);
  }

  return exportCliProxyModelAliases(collected);
}
