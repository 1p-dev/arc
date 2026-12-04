import { readFileSync } from "node:fs";
import path from "node:path";
import type { ModelApi, ModelDefinitionConfig } from "player-one/plugin-sdk/provider-models";
import type {
  DiscoveredRouterModelRaw,
  EnrichedRouterModel,
  RouterCapabilityReport,
  RouterCostMode,
  RouterModelMapConfig,
  RouterModelMapEntry,
  RouterModelMapMatchers,
  RouterModelMappingStatus,
} from "player-one/plugin-sdk/router-provider";
import { resolveStateDir } from "player-one/plugin-sdk/state-paths";

type ModelCapabilityGrade = NonNullable<NonNullable<ModelDefinitionConfig["capabilities"]>[string]>;

const SELF_HOSTED_DEFAULT_CONTEXT_WINDOW = 128000;
const SELF_HOSTED_DEFAULT_MAX_TOKENS = 8192;
const SELF_HOSTED_DEFAULT_COST: ModelDefinitionConfig["cost"] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

const SUPPORTED_MODEL_API_MAP: Record<ModelApi, true> = {
  "openai-completions": true,
  "openai-responses": true,
  "openai-codex-responses": true,
  "anthropic-messages": true,
  "google-generative-ai": true,
  "github-copilot": true,
  "bedrock-converse-stream": true,
  ollama: true,
};

function isSupportedModelApi(value: unknown): value is ModelApi {
  return typeof value === "string" && Object.hasOwn(SUPPORTED_MODEL_API_MAP, value);
}

function getOwnWireBaseUrl(
  wireBaseUrls: Partial<Record<ModelApi, string>> | undefined,
  api: string | undefined,
): string | undefined {
  if (!wireBaseUrls || !isSupportedModelApi(api) || !Object.hasOwn(wireBaseUrls, api)) {
    return undefined;
  }
  const value = wireBaseUrls[api];
  return typeof value === "string" ? value : undefined;
}

/** Subset of curated model metadata needed to enrich a router-discovered model. */
export type RouterCanonicalModelRow = {
  provider: string;
  id: string;
  name: string;
  api?: ModelApi;
  reasoning: boolean;
  input: Array<"text" | "image" | "document">;
  contextWindow?: number;
  maxTokens?: number;
  cost?: ModelDefinitionConfig["cost"];
  capabilities?: Partial<Record<string, ModelCapabilityGrade>>;
};

/** Pure catalogue lookup callbacks injected by callers so this module stays leaf-only. */
export type RouterCatalogueLookup = {
  /** Find a row by exact `<provider>/<id>` (including `otherIds` and optional supersession). */
  findRow: (
    provider: string,
    id: string,
    opts?: { followSupersession?: boolean },
  ) => RouterCanonicalModelRow | undefined;
  /** Find all canonical maker rows matching a bare model id (after optional normalization). */
  findByBareId: (id: string, opts?: { followSupersession?: boolean }) => readonly RouterCanonicalModelRow[];
};

const SAFE_PROVIDER_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const THINKING_SUFFIX_RE = /^(?<base>.+?)\((?<effort>off|minimal|low|medium|high|xhigh|max|adaptive)\)$/i;
const TRAILING_EFFORT_BRACKET_RE =
  /(?:\s*(?:\(\s*(?:off|minimal|low|medium|high|xhigh|extra\s*high|max|adaptive|thinking)\s*\)|\[\s*(?:off|minimal|low|medium|high|xhigh|extra\s*high|max|adaptive|thinking)\s*\]))+$/iu;

/**
 * Strip trailing parenthesised/bracketed effort words (`(High)`, `(XHigh)`,
 * `(Medium)`, `(Low)`, `(Thinking)`, `[high]`) from a model display name while
 * preserving non-effort qualifiers (`(Tiered)`, `(Nano Banana 2)`, `(Custom Tools)`).
 */
export function stripEffortFromModelName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    return trimmed;
  }
  const cleaned = trimmed.replace(TRAILING_EFFORT_BRACKET_RE, "").trim();
  return cleaned || trimmed;
}

const OWNED_BY_TO_PROVIDER: ReadonlyMap<string, string> = new Map<string, string>([
  ["anthropic", "anthropic"],
  ["claude", "anthropic"],
  ["openai", "openai"],
  ["google", "google"],
  ["gemini", "google"],
  ["xai", "xai"],
  ["x-ai", "xai"],
  ["mistral", "mistral"],
  ["mistralai", "mistral"],
  ["deepseek", "deepseek"],
  ["moonshot", "moonshot"],
  ["moonshotai", "moonshot"],
  ["minimax", "minimax"],
  ["zai", "zai"],
  ["zhipu", "zai"],
]);

const DEFAULT_MATCHERS: Required<RouterModelMapMatchers> = {
  stripThinkingSuffix: true,
  useOwnedByHint: true,
  normalizeClaudeDots: true,
  followCatalogueSupersession: false,
};

/**
 * Identity lookups never follow the catalogue's `superseded` map: a router id
 * that the catalogue replaced is its own (older) model, so taking the
 * successor's name, context or effort would misstate what the router runs.
 * The `followCatalogueSupersession` matcher flag is still parsed for older
 * override files, but it no longer changes identity.
 */
const IDENTITY_LOOKUP = { followSupersession: false } as const;

/** A router-specific hint for which maker row a router id stands for (for example an upstream channel's own id). */
export type RouterIdentityHint = {
  /** The id to look up in the maker's catalogue, with any channel suffix removed. */
  baseId: string;
  /** The canonical maker provider (`anthropic`, `google`, ...). */
  makerProvider: string;
};

export function splitCanonicalRef(ref: string): { provider: string; modelId: string } | undefined {
  const trimmed = ref.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash >= trimmed.length - 1) {
    return undefined;
  }
  const provider = trimmed.slice(0, slash).trim().toLowerCase();
  const modelId = trimmed.slice(slash + 1).trim();
  if (!provider || !modelId) {
    return undefined;
  }
  return { provider, modelId };
}

export function stripRouterThinkingSuffix(routerId: string): { baseId: string; pinnedEffort?: string } {
  const match = THINKING_SUFFIX_RE.exec(routerId.trim());
  if (!match?.groups?.base || !match.groups.effort) {
    return { baseId: routerId.trim() };
  }
  return {
    baseId: match.groups.base.trim(),
    pinnedEffort: match.groups.effort.toLowerCase(),
  };
}

function claudeDotVariants(id: string): string[] {
  const variants = new Set<string>([id]);
  const dashed = id
    .replace(/^claude-(\d+)\.(\d+)-/iu, "claude-$1-$2-")
    .replace(/^claude-([a-z]+)-(\d+)\.(\d+)$/iu, "claude-$1-$2-$3");
  const dotted = id
    .replace(/^claude-(\d+)-(\d+)-/iu, "claude-$1.$2-")
    .replace(/^claude-([a-z]+)-(\d+)-(\d+)$/iu, "claude-$1-$2.$3");
  variants.add(dashed);
  variants.add(dotted);
  return [...variants];
}

function findEntry(map: RouterModelMapConfig | undefined, routerId: string): RouterModelMapEntry | undefined {
  if (!map?.entries?.length) {
    return undefined;
  }
  const lower = routerId.trim().toLowerCase();
  return map.entries.find((entry) => entry.routerId.trim().toLowerCase() === lower);
}

function resolveMatchers(
  defaultMap: RouterModelMapConfig | undefined,
  operatorOverride: RouterModelMapConfig | undefined,
): Required<RouterModelMapMatchers> {
  return {
    ...DEFAULT_MATCHERS,
    ...defaultMap?.matchers,
    ...operatorOverride?.matchers,
  };
}

function lookupCanonicalFromEntry(
  entry: RouterModelMapEntry,
  catalogLookup: RouterCatalogueLookup,
): RouterCanonicalModelRow | undefined {
  const parsed = splitCanonicalRef(entry.canonical);
  if (!parsed) {
    return undefined;
  }
  return catalogLookup.findRow(parsed.provider, parsed.modelId, IDENTITY_LOOKUP);
}

function matchIdentityHint(params: {
  hint: RouterIdentityHint;
  matchers: Required<RouterModelMapMatchers>;
  catalogLookup: RouterCatalogueLookup;
}): RouterCanonicalModelRow | undefined {
  const { hint, matchers, catalogLookup } = params;
  const maker = hint.makerProvider.trim().toLowerCase();
  const baseId = hint.baseId.trim();
  if (!maker || !baseId) {
    return undefined;
  }
  const candidates = matchers.normalizeClaudeDots ? claudeDotVariants(baseId) : [baseId];
  for (const candidate of candidates) {
    const hit = catalogLookup.findRow(maker, candidate, IDENTITY_LOOKUP);
    if (hit) {
      return hit;
    }
  }
  return undefined;
}

function matchAgainstCatalogue(params: {
  baseId: string;
  ownedBy?: string;
  matchers: Required<RouterModelMapMatchers>;
  catalogLookup: RouterCatalogueLookup;
}): RouterCanonicalModelRow | undefined {
  const { baseId, ownedBy, matchers, catalogLookup } = params;

  // 1. Exact `<provider>/<id>` router id.
  const qualified = splitCanonicalRef(baseId);
  if (qualified) {
    const candidates = matchers.normalizeClaudeDots ? claudeDotVariants(qualified.modelId) : [qualified.modelId];
    for (const candidate of candidates) {
      const hit = catalogLookup.findRow(qualified.provider, candidate, IDENTITY_LOOKUP);
      if (hit) {
        return hit;
      }
    }
  }

  const bareCandidates = matchers.normalizeClaudeDots ? claudeDotVariants(baseId) : [baseId];

  // 2. `owned_by` hint + bare id.
  if (matchers.useOwnedByHint && ownedBy) {
    const hintedProvider = OWNED_BY_TO_PROVIDER.get(ownedBy.trim().toLowerCase());
    if (hintedProvider) {
      for (const candidate of bareCandidates) {
        const hit = catalogLookup.findRow(hintedProvider, candidate, IDENTITY_LOOKUP);
        if (hit) {
          return hit;
        }
      }
    }
  }

  // 3. Unique bare-id match across canonical maker providers.
  for (const candidate of bareCandidates) {
    const hits = catalogLookup.findByBareId(candidate, IDENTITY_LOOKUP);
    if (hits.length === 1) {
      return hits[0];
    }
  }
  return undefined;
}

function toDispatchInput(input: readonly ("text" | "image" | "document")[]): Array<"text" | "image"> {
  const filtered = input.filter((kind): kind is "text" | "image" => kind === "text" || kind === "image");
  return filtered.length > 0 ? filtered : ["text"];
}

function resolvePricing(params: {
  rawModel: DiscoveredRouterModelRaw;
  matchedEntry?: RouterModelMapEntry;
  canonicalRow?: RouterCanonicalModelRow;
}): { cost: ModelDefinitionConfig["cost"]; costUnknown: boolean; costMode: RouterCostMode } {
  const { rawModel, matchedEntry, canonicalRow } = params;
  const mode = matchedEntry?.costMode;
  if (mode === "override" && matchedEntry?.costOverride) {
    return { cost: matchedEntry.costOverride, costUnknown: false, costMode: "override" };
  }
  if (mode === "zero") {
    return { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUnknown: false, costMode: "zero" };
  }
  if (rawModel.cost) {
    return { cost: rawModel.cost, costUnknown: false, costMode: "override" };
  }
  if (mode === "canonical" && canonicalRow?.cost) {
    return { cost: canonicalRow.cost, costUnknown: false, costMode: "canonical" };
  }
  // Never fabricate a $0 or canonical price when the router did not report pricing
  // and no explicit costMode asked for canonical/zero pricing. Keep numeric zeroes
  // strictly for pi-ai's unguarded calculateCost while marking `costUnknown: true`.
  return { cost: SELF_HOSTED_DEFAULT_COST, costUnknown: true, costMode: "unknown" };
}

/**
 * Pure inbound model-map engine (plan.md §3.3 & §3.4):
 * 1. Operator override (`$PLAYER_ONE_STATE_DIR/router-model-maps/<providerId>.json`)
 * 2. Extension default map
 * 3. Deterministic matcher against live `models.1p.dev`
 * 4. Unmapped fallback preserving ONLY real router-reported metadata (never inventing
 *    grades, prices, or a displayed 128k context window).
 */
export function resolveRouterModelMapping(params: {
  rawModel: DiscoveredRouterModelRaw;
  defaultApi?: ModelApi;
  wireBaseUrls?: Partial<Record<ModelApi, string>>;
  defaultMap?: RouterModelMapConfig;
  operatorOverride?: RouterModelMapConfig;
  catalogLookup: RouterCatalogueLookup;
  routerCapabilities?: RouterCapabilityReport;
  /** Router-specific identity hint, tried after the maps and before the generic matcher. */
  identityHint?: RouterIdentityHint;
}): EnrichedRouterModel {
  const { rawModel, defaultApi, wireBaseUrls, defaultMap, operatorOverride, catalogLookup, routerCapabilities } =
    params;
  const routerId = rawModel.id.trim();
  const matchers = resolveMatchers(defaultMap, operatorOverride);
  const stripped = matchers.stripThinkingSuffix ? stripRouterThinkingSuffix(routerId) : { baseId: routerId };

  const overrideEntry = findEntry(operatorOverride, routerId) ?? findEntry(operatorOverride, stripped.baseId);
  const defaultEntry = overrideEntry
    ? undefined
    : (findEntry(defaultMap, routerId) ?? findEntry(defaultMap, stripped.baseId));
  const matchedEntry = overrideEntry ?? defaultEntry;

  let mappingStatus: RouterModelMappingStatus = "unmapped";
  let canonicalRow: RouterCanonicalModelRow | undefined;
  let canonicalRef: string | undefined;

  if (matchedEntry) {
    mappingStatus = overrideEntry ? "override" : "extension-map";
    canonicalRef = matchedEntry.canonical.trim();
    canonicalRow = lookupCanonicalFromEntry(matchedEntry, catalogLookup);
    if (canonicalRow) {
      canonicalRef = `${canonicalRow.provider}/${canonicalRow.id}`;
    }
  } else {
    canonicalRow =
      (params.identityHint ? matchIdentityHint({ hint: params.identityHint, matchers, catalogLookup }) : undefined) ??
      matchAgainstCatalogue({
        baseId: stripped.baseId,
        ownedBy: rawModel.ownedBy,
        matchers,
        catalogLookup,
      });
    if (canonicalRow) {
      mappingStatus = "catalogue-match";
      canonicalRef = `${canonicalRow.provider}/${canonicalRow.id}`;
    }
  }

  const chosenApi: ModelApi = isSupportedModelApi(matchedEntry?.wire)
    ? matchedEntry.wire
    : isSupportedModelApi(canonicalRow?.api)
      ? canonicalRow.api
      : isSupportedModelApi(rawModel.api)
        ? rawModel.api
        : isSupportedModelApi(defaultApi)
          ? defaultApi
          : "openai-completions";
  const wireBaseUrl = getOwnWireBaseUrl(wireBaseUrls, chosenApi);
  const rawRouterName =
    rawModel.displayName?.trim() ||
    (rawModel.name && rawModel.name.trim() !== routerId ? rawModel.name.trim() : undefined);
  const routerGivenName = rawRouterName ? stripEffortFromModelName(rawRouterName) : undefined;
  // Effort levels never appear in model names (Frank, 4 Dec 2026); pinned ids
  // express their level solely through their fixed effort spec.
  const displayName = routerGivenName || canonicalRow?.name || routerId;

  const routerContext =
    typeof rawModel.contextWindow === "number" && Number.isFinite(rawModel.contextWindow) && rawModel.contextWindow > 0
      ? Math.floor(rawModel.contextWindow)
      : undefined;
  const canonicalContext =
    typeof canonicalRow?.contextWindow === "number" && canonicalRow.contextWindow > 0
      ? Math.floor(canonicalRow.contextWindow)
      : undefined;
  const knownContext = routerContext ?? canonicalContext;

  const routerMaxTokens =
    typeof rawModel.maxTokens === "number" && Number.isFinite(rawModel.maxTokens) && rawModel.maxTokens > 0
      ? Math.floor(rawModel.maxTokens)
      : undefined;
  const canonicalMaxTokens =
    typeof canonicalRow?.maxTokens === "number" && canonicalRow.maxTokens > 0
      ? Math.floor(canonicalRow.maxTokens)
      : undefined;
  const knownMaxTokens = routerMaxTokens ?? canonicalMaxTokens; // secret-scan-ok: model output token limit

  const pricing = resolvePricing({ rawModel, matchedEntry, canonicalRow });
  const capabilities = rawModel.capabilities
    ? { ...rawModel.capabilities }
    : canonicalRow?.capabilities
      ? (Object.fromEntries(
          Object.entries(canonicalRow.capabilities).filter(([, grade]) => grade !== undefined),
        ) as Record<string, ModelCapabilityGrade>)
      : undefined;
  const billing = matchedEntry?.billing ?? rawModel.billing;

  return {
    id: routerId,
    name: displayName,
    api: chosenApi,
    ...(wireBaseUrl ? { baseUrl: wireBaseUrl } : {}),
    reasoning: rawModel.reasoning ?? canonicalRow?.reasoning ?? false,
    input: rawModel.input ?? (canonicalRow ? toDispatchInput(canonicalRow.input) : ["text"]),
    cost: pricing.cost,
    contextWindow: knownContext ?? SELF_HOSTED_DEFAULT_CONTEXT_WINDOW,
    maxTokens: knownMaxTokens ?? SELF_HOSTED_DEFAULT_MAX_TOKENS, // secret-scan-ok: model output token limit
    ...(capabilities && Object.keys(capabilities).length > 0 ? { capabilities } : {}),
    ...(canonicalRef ? { canonicalRef } : {}),
    mappingStatus,
    contextWindowKnown: knownContext !== undefined,
    maxTokensKnown: knownMaxTokens !== undefined,
    costUnknown: pricing.costUnknown,
    costMode: pricing.costMode,
    ...(billing ? { billing } : {}),
    ...(stripped.pinnedEffort ? { pinnedEffort: stripped.pinnedEffort } : {}),
    ...(routerCapabilities ? { routerCapabilities } : {}),
  };
}

/** Validate a parsed JSON object as a `RouterModelMapConfig` at the disk boundary. */
export function parseRouterModelMapConfig(raw: unknown): RouterModelMapConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1 || !Array.isArray(obj.entries)) {
    return undefined;
  }
  const entries: RouterModelMapEntry[] = [];
  for (const item of obj.entries) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const row = item as Record<string, unknown>;
    const routerId = typeof row.routerId === "string" ? row.routerId.trim() : "";
    const canonical = typeof row.canonical === "string" ? row.canonical.trim() : "";
    if (!routerId || !canonical) {
      continue;
    }
    const trimmedWire = typeof row.wire === "string" ? row.wire.trim() : undefined;
    const wire = trimmedWire && isSupportedModelApi(trimmedWire) ? trimmedWire : undefined;
    entries.push({
      routerId,
      canonical,
      ...(wire ? { wire } : {}),
      ...(row.costMode === "canonical" ||
      row.costMode === "zero" ||
      row.costMode === "override" ||
      row.costMode === "unknown"
        ? { costMode: row.costMode }
        : {}),
      ...(row.costOverride && typeof row.costOverride === "object"
        ? { costOverride: row.costOverride as ModelDefinitionConfig["cost"] }
        : {}),
    });
  }
  const rawMatchers =
    obj.matchers && typeof obj.matchers === "object" && !Array.isArray(obj.matchers)
      ? (obj.matchers as Record<string, unknown>)
      : undefined;
  const matchers: RouterModelMapMatchers | undefined = rawMatchers
    ? {
        ...(typeof rawMatchers.stripThinkingSuffix === "boolean"
          ? { stripThinkingSuffix: rawMatchers.stripThinkingSuffix }
          : {}),
        ...(typeof rawMatchers.useOwnedByHint === "boolean" ? { useOwnedByHint: rawMatchers.useOwnedByHint } : {}),
        ...(typeof rawMatchers.normalizeClaudeDots === "boolean"
          ? { normalizeClaudeDots: rawMatchers.normalizeClaudeDots }
          : {}),
        ...(typeof rawMatchers.followCatalogueSupersession === "boolean"
          ? { followCatalogueSupersession: rawMatchers.followCatalogueSupersession }
          : {}),
      }
    : undefined;
  return {
    version: 1,
    ...(matchers ? { matchers } : {}),
    entries,
  };
}

/** Resolve `$PLAYER_ONE_STATE_DIR/router-model-maps/<providerId>.json`, refusing traversal. */
export function operatorRouterModelMapPath(providerId: string, stateDir = resolveStateDir()): string | undefined {
  const trimmed = providerId.trim();
  if (!SAFE_PROVIDER_FILE.test(trimmed)) {
    return undefined;
  }
  return path.join(stateDir, "router-model-maps", `${trimmed}.json`);
}

/** Read an operator's local router model-map override file, or undefined if absent/invalid. */
export function readOperatorRouterModelMap(
  providerId: string,
  stateDir = resolveStateDir(),
): RouterModelMapConfig | undefined {
  const filePath = operatorRouterModelMapPath(providerId, stateDir);
  if (!filePath) {
    return undefined;
  }
  try {
    const text = readFileSync(filePath, "utf8");
    return parseRouterModelMapConfig(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function yamlQuote(value: string): string {
  return JSON.stringify(value);
}

/**
 * Pure outbound alias exporter (plan.md §3.3): emits CLIProxyAPI `models` /
 * `oauth-model-alias` YAML entries aligning upstream router ids to Arc's
 * canonical model ids.
 */
export function exportCliProxyModelAliases(
  entries: readonly Pick<RouterModelMapEntry, "routerId" | "canonical">[],
): string {
  const grouped = new Map<string, Array<{ name: string; alias: string }>>();
  for (const entry of entries) {
    const parsed = splitCanonicalRef(entry.canonical);
    if (!parsed) {
      continue;
    }
    const list = grouped.get(parsed.provider) ?? [];
    list.push({ name: entry.routerId.trim(), alias: parsed.modelId });
    grouped.set(parsed.provider, list);
  }
  const lines: string[] = ["oauth-model-alias:"];
  const providers = [...grouped.keys()].toSorted((a, b) => a.localeCompare(b));
  for (const provider of providers) {
    lines.push(`  ${provider}:`);
    const rows = (grouped.get(provider) ?? []).toSorted((a, b) => a.name.localeCompare(b.name));
    for (const row of rows) {
      lines.push(`    - name: ${yamlQuote(row.name)}`);
      lines.push(`      alias: ${yamlQuote(row.alias)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
