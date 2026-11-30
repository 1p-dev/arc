import type { EffortLevel } from "../../catalog/catalogue-format.js";
import type { ModelApi, ModelCapabilityGrade, ModelDefinitionConfig } from "../../config/types.models.js";

/** Observed status of one router capability on a live connection. */
export type RouterCapabilityStatus = "verified" | "unverified" | "dropped";

/** Summary of which wire protocols and model features a router connection carries. */
export type RouterCapabilityReport = {
  checkedAt: number;
  wires: Partial<Record<ModelApi, RouterCapabilityStatus>>;
  promptCache: RouterCapabilityStatus;
  nativeAnthropicWire: RouterCapabilityStatus;
  thinking: RouterCapabilityStatus;
  sessionAffinity: RouterCapabilityStatus;
  /** Plain-language notices explaining any degraded or dropped capabilities. */
  notices: string[];
};

/** How a router model's per-turn cost is priced. */
export type RouterCostMode = "canonical" | "zero" | "override" | "unknown";

/** Optional billing metadata reported directly by a router (never invented). */
export type RouterModelBilling = {
  mode: "plan" | "per-token" | "free" | "included";
  label?: string;
};

/**
 * The service behind a router that serves one of its models, when that is not
 * the model's maker (for example Antigravity serving Claude). `kind` is a short
 * stable id, `label` what a person reads.
 */
export type RouterModelUpstream = {
  kind: string;
  label: string;
};

/** How a router-discovered model was matched to the signed catalogue. */
export type RouterModelMappingStatus = "override" | "extension-map" | "catalogue-match" | "unmapped";

/** Raw model metadata parsed from a router's `/models` endpoint before enrichment. */
export type DiscoveredRouterModelRaw = {
  id: string;
  name?: string;
  displayName?: string;
  ownedBy?: string;
  api?: ModelApi;
  contextWindow?: number;
  maxTokens?: number;
  input?: Array<"text" | "image">;
  reasoning?: boolean;
  capabilities?: Record<string, ModelCapabilityGrade>;
  cost?: ModelDefinitionConfig["cost"];
  billing?: RouterModelBilling;
  /** Original JSON entry from `/models`, preserved for router-specific enrichment. */
  raw?: Record<string, unknown>;
};

/** Model definition produced by a router provider's `enrichDiscoveredModels` hook. */
export type EnrichedRouterModel = ModelDefinitionConfig & {
  /** Resolved per-model base URL (overrides the provider connection's root baseUrl). */
  baseUrl?: string;
  /** Canonical `<provider>/<modelId>` in the curated catalogue when matched. */
  canonicalRef?: string;
  /** How this router model was matched (or `"unmapped"` for local/custom models). */
  mappingStatus?: RouterModelMappingStatus;
  /** True only when the router or a matched catalogue row supplied a real context window. */
  contextWindowKnown?: boolean;
  /** True only when the router or a matched catalogue row supplied a real output limit. */
  maxTokensKnown?: boolean;
  /** True when price is unknown (must read as unknown, never $0.00). */
  costUnknown?: boolean;
  /** Active pricing posture for this model on the router. */
  costMode?: RouterCostMode;
  /** Billing posture reported by the router or configured by the operator. */
  billing?: RouterModelBilling;
  /** Effort level extracted from a router thinking suffix such as `model(high)`. */
  pinnedEffort?: string;
  /**
   * Highest effort level this router id takes (for example an upstream channel
   * id that tops out at `high`). The effort ladder offered is the canonical
   * model's, cut at this level.
   */
  effortCeiling?: EffortLevel;
  /** True when this router id cannot switch thinking off: `off` leaves its ladder. */
  effortWithoutOff?: boolean;
  /**
   * The service behind the router that serves this id. Core derives it from the
   * router's declaration (`describeUpstreams`): the row's one upstream, when the
   * router says which plan it is; a hook's own value is not used.
   */
  upstream?: RouterModelUpstream;
  /** Ids of the router's upstreams (`describeUpstreams`) that serve this id. Set by core. */
  upstreams?: string[];
  /** Latest capability report known for the router serving this model. */
  routerCapabilities?: RouterCapabilityReport;
};

export type RouterModelMapMatchers = {
  /** Strip trailing effort suffix such as `claude-sonnet-5-5(high)` -> base id + pinned effort. */
  stripThinkingSuffix?: boolean;
  /** Use `/v1/models` `owned_by` to narrow canonical maker lookup. */
  useOwnedByHint?: boolean;
  /** Normalize dotted/dashed Claude version spellings (`claude-4.5-sonnet` <-> `claude-4-5-sonnet`). */
  normalizeClaudeDots?: boolean;
  /**
   * Parsed for older override files only: identity never follows the signed
   * catalogue's `superseded` map, since an older router id is its own model.
   */
  followCatalogueSupersession?: boolean;
};

export type RouterModelMapEntry = {
  routerId: string;
  canonical: string;
  wire?: ModelApi;
  costMode?: RouterCostMode;
  costOverride?: ModelDefinitionConfig["cost"] | null;
  billing?: RouterModelBilling;
};

export type RouterModelMapConfig = {
  version: 1;
  matchers?: RouterModelMapMatchers;
  entries: RouterModelMapEntry[];
};

export type ProviderRouterWireBaseUrlsFn = (baseUrl: string) => Partial<Record<ModelApi, string>>;

export type ProviderEnrichDiscoveredModelsContext = {
  provider: string;
  baseUrl: string;
  defaultApi?: ModelApi;
  models: readonly DiscoveredRouterModelRaw[];
  wireBaseUrls?: Partial<Record<ModelApi, string>>;
  routerCapabilities?: RouterCapabilityReport;
};

export type ProviderProbeRouterCapabilitiesContext = {
  provider: string;
  baseUrl: string;
  apiKey?: string;
  accountId?: string;
  wireBaseUrls?: Partial<Record<ModelApi, string>>;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

/** Static manifest flags declaring which router hooks a provider plugin exposes. */
export type ProviderRouterCapabilities = {
  wireBaseUrls?: true;
  enrichDiscoveredModels?: true;
  probeRouterCapabilities?: true;
  describeUpstreams?: true;
};

/** How a router's plan is paid for, as far as the router says: a sign-in plan, a pay-per-use key, included, or not known. */
export type RouterUpstreamKind = "subscription" | "api" | "included" | "unknown";

/** Where a router's declaration of what is behind it comes from. */
export type RouterUpstreamSource = "management" | "model-list" | "declared";

/** One account behind a router, as the router names it. Never a secret: no key, no token. */
export type RouterUpstreamAccount = {
  /** The router's own handle for the account (CLIProxyAPI's `auth_index`). */
  ref: string;
  /** What a person reads: an email or the router's label; for an API key, the router's label or "Key 1", never the key. */
  label: string;
  status: "active" | "cooling" | "blocked" | "needs-sign-in" | "disabled" | "error";
  /** When a cooling or blocked account may serve again (epoch ms). */
  retryAt?: number;
};

/**
 * One company-and-plan behind a router (Claude Code, Antigravity, an OpenAI
 * key...), with the router model ids it serves. The picker, the usage meters
 * and Accounts read the same declaration (plan-v2 B0).
 */
export type RouterUpstream = {
  /** Stable within one router: "claude-code", "antigravity", "anthropic", "compat:<name>". */
  id: string;
  /** The maker or company: "anthropic", "openai", "google", "xai", ... */
  company: string;
  kind: RouterUpstreamKind;
  /** What a person reads: "Claude Code", "Antigravity", "Anthropic". */
  label: string;
  /** The plan's own name, when the router knows it (Codex's `plus`). */
  plan?: string;
  /** Empty when the router does not say. */
  accounts: RouterUpstreamAccount[];
  /** Router model ids this upstream serves. */
  models: string[];
  source: RouterUpstreamSource;
};

export type ProviderDescribeUpstreamsContext = {
  provider: string;
  baseUrl: string;
  /** The router's own `/models` answer, as discovery parsed it. */
  models: readonly DiscoveredRouterModelRaw[];
};
