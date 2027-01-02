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
 * The "via" tag on a router row: the one upstream that serves it, when the
 * router says which plan that is and it is not the model's maker's own company
 * (Antigravity serving Claude). A row in a picker group already reads its plan
 * from the group, so the tag is kept only where it still tells something.
 */
export type RouterModelUpstream = {
  /** The upstream's id in the router's declaration (`antigravity`, `compat:my-lan-box`), not a kind. */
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
  /** True when the matched canonical curated row is marked `manualOnly: true` (explicit selection only). */
  manualOnly?: boolean;
  /**
   * Display-only canonical maker provider id (e.g. `"anthropic"`, `"openai"`) derived from `/v1/models` `owned_by`
   * when an unmapped router row has no curated `canonicalRef`. Used solely for picker grouping; capabilities, pricing,
   * and effort remain gated strictly on `canonicalRef`.
   */
  maker?: string;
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
  /** Discrete effort levels explicitly declared by the router/channel for this id. */
  routerEffortLevels?: EffortLevel[];
  /**
   * True when this router id is a variant of its canonical model rather than the model itself (an upstream channel's
   * `-tiered` or `-thinking` id): it keeps the maker's identity for its facts, but never stands in for a pick of the
   * canonical model.
   */
  variant?: boolean;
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
  /**
   * Optional router-supplied names for discovered ids. A name brings no grades, price or effort.
   * can't pass for another model, and none reads like a key. From the management API when a key is linked, else from
   * the router's Claude-shaped model list (`claude-*` ids only). A name brings no grades, price or effort.
   */
  routerNames?: Readonly<Record<string, string>>;
  /**
   * The effort the router itself defines for an id that only one channel serves (CLIProxyAPI's
   * `model-definitions/<channel>`), checked by core: its levels, and whether thinking can be switched off.
   */
  routerEffort?: Readonly<Record<string, RouterModelEffortDefinition>>;
};

/** One id's effort as the router defines it: its discrete levels, and whether a zero budget (Off) runs. */
export type RouterModelEffortDefinition = {
  levels: EffortLevel[];
  zeroAllowed: boolean;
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
  /**
   * The router answers `/v1/models` per client key (each key lists only what its plan lets it call), so discovery
   * reads the list once per account with that account's own key, keeps each account's last good list across restarts,
   * and routes a model only to the accounts whose list carries it. Such a router is centrally managed: it is
   * discovered whatever its stored discovery flag says.
   */
  perKeyModels?: true;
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
  /**
   * What the router's management API reports about the accounts behind it, read by core with the management key the
   * router panel linked (plan-v2 B-2), already stripped of every key and token. Absent when no key is linked or the
   * read failed: the hook then declares from `models` alone.
   */
  management?: RouterManagementView;
};

/** One model an account serves, as the router's management API names it. */
export type RouterManagementModel = {
  id: string;
  displayName?: string;
  ownedBy?: string;
};

/**
 * One account behind a router, as core hands it to `describeUpstreams`. Never a key or a token: no `account` field
 * (the raw key on an API-key account), no `id_token` beyond Codex's plan, no file name or path, and no label or email
 * on an account that isn't a sign-in (a key account's label can be its key).
 */
export type RouterManagementAccount = {
  /** The router's own handle (CLIProxyAPI's `auth_index`). */
  ref: string;
  /** The router's credential type, lower case (`claude`, `codex`, `antigravity`, `openai-compatibility-<name>`). */
  type: string;
  /** A sign-in (OAuth) account, not a key. */
  signIn: boolean;
  /** Sign-ins only: the router's label for the account. */
  label?: string;
  /** Sign-ins only: the account's email. */
  email?: string;
  /** The plan the account is on, when the router says (Codex's `plus`). */
  plan?: string;
  status?: string;
  disabled: boolean;
  unavailable: boolean;
  requiresSignIn: boolean;
  quotaBlocked: boolean;
  /** When the router will try the account again (epoch ms). */
  nextRetryAt?: number;
  /** The account's cooldowns: `credential` scope covers the whole account, `model` one model. */
  cooldowns: Array<{ scope: string; retryAt?: number }>;
  /** The models this account serves. */
  models: RouterManagementModel[];
  /**
   * The model prefix the router routes to this account alone (`<prefix>/<model>`), when one is set and has the shape
   * `isRouterAccountPrefix` accepts. An account without one is served only through the pool.
   */
  prefix?: string;
};

/**
 * One Arc account derived from one account behind a router (full-integration plan, the plan repo
 * the router integration plan). It exists while the router lists an account
 * with a valid prefix, and goes when the router drops it or the connection is removed. It uses the connection's own
 * client key and sends `<prefix>/<model>`, so only that account answers. Arc keeps no mapping of its own: every field
 * comes from the latest management read.
 */
export type RouterDerivedAccount = {
  /** The Arc auth profile id: `<provider>:<prefix>` (`routerDerivedProfileId`). */
  profileId: string;
  /** The router's own handle for the account (CLIProxyAPI's `auth_index`). */
  ref: string;
  /** The account's model prefix in the router, opaque (`a1`, `a2`), never an email or a plan name. */
  prefix: string;
  /** The router's credential type, lower case (`claude`, `codex`, `antigravity`, `xai`). */
  type: string;
  /** True when the upstream account behind the router is an OAuth sign-in rather than an API key. */
  signIn?: boolean;
  /** Sign-ins only: the router's label for the account. Operator-only surfaces. */
  label?: string;
  /** Sign-ins only: the account's email address from the router. Operator-only surfaces. */
  email?: string;
  /** The plan the account is on, when the router says. */
  plan?: string;
  /** When the management view that produced this account was observed (epoch ms). */
  observedAt?: number;
  /** The router itself has switched the account off; Arc shows it read-only and routes nothing to it. */
  disabledInRouter: boolean;
  /** The router still lists this credential with zero models right now; nothing routes to it until models return. */
  notServing?: true;
  /** The router reports the account's sign-in has failed and needs re-auth in the router's own panel. */
  requiresSignIn?: boolean;
  /** The router reports the account is blocked on quota. */
  quotaBlocked?: boolean;
  /** The router reports the account is unavailable. */
  unavailable?: boolean;
  /** When the router will try the account again (epoch ms), when cooling or quota-blocked. */
  nextRetryAt?: number;
  /** The account's own model ids, without the prefix. */
  models: string[];
};

/**
 * What the provider's stream wrapper is told when the turn's resolved account is a derived one, so it can send
 * `<prefix>/<model>`. Absent for the connection's own (pooled) account.
 */
export type RouterAccountRoute = {
  profileId: string;
  prefix: string;
};

/** One model as a channel's definitions list it (CLIProxyAPI `model-definitions/<channel>`), stripped. */
export type RouterManagementModelDefinition = {
  id: string;
  /** Its discrete effort levels; empty when it has a budget only, or no thinking at all. */
  levels: EffortLevel[];
  /** True only when the router says a zero budget (thinking off) is allowed. */
  zeroAllowed: boolean;
};

/** Everything core read from a router's management API, stripped (see `RouterManagementAccount`). */
export type RouterManagementView = {
  observedAt: number;
  accounts: RouterManagementAccount[];
  /** Prefixes held by two or more raw credentials in the read (dropped from `account.prefix`, never carried forward). */
  sharedPrefixes?: string[];
  /** Per channel (an account `type`), the models it defines, when the router was asked (B-4: Antigravity only). */
  modelDefinitions?: Record<string, RouterManagementModelDefinition[]>;
};

/**
 * What a router's bundled plugin read from its management API, raw, for core to strip: the account list and, per
 * account ref, that account's models. Core never hands this on as it is.
 */
export type RouterManagementRead =
  | {
      ok: true;
      credentials: unknown;
      modelsByRef: Record<string, unknown>;
      /** Per channel, that channel's model definitions answer (B-4), when the plugin read it. */
      modelDefinitions?: Record<string, unknown>;
      /** Account refs whose model list failed to load (malformed or all enabled accounts empty). */
      unreadableModelRefs?: string[];
    }
  | {
      ok: false;
      error: string;
      /** Why the read failed, when the plugin can tell (T-1209): the router card says it in plain words. */
      failure?: "key_refused" | "redirect_to_signin" | "unreachable";
    };

/**
 * `readRouterManagement` context: the management key the router panel linked, the root it was linked on, and a
 * fetch core guards (a key the router refused is not sent again while its hold lasts).
 */
export type ProviderReadRouterManagementContext = {
  provider: string;
  token: string;
  routerRoot: string;
  timeoutMs: number;
  fetchFn: typeof fetch;
};

/**
 * One name Arc gives an account behind a router (A-1201-12): the account's ref (`auth_index`) and the prefix to set.
 * An empty prefix takes back a name the same naming run gave, after a later write in that run failed.
 */
export type RouterAccountNameAssignment = { ref: string; prefix: string };

/** What became of one assignment. `skipped`: the router showed the account already named, or couldn't tell. */
export type RouterAccountNameOutcome = {
  ref: string;
  prefix: string;
  outcome: "named" | "cleared" | "skipped" | "failed";
  /** The router's HTTP status, on a failed write. */
  status?: number;
  reason?: string;
};

/**
 * What the bundled plugin's `assignRouterAccountPrefixes` did, in the order asked. Not ok when a write failed or was
 * refused: it stops there, and every assignment after it is left undone (absent from `results`).
 */
export type RouterAccountNamingWrite =
  | { ok: true; results: RouterAccountNameOutcome[] }
  | { ok: false; error: string; results: RouterAccountNameOutcome[] };

/** `assignRouterAccountPrefixes` context: the read's own context (key, root, guarded fetch), plus what to name. */
export type ProviderAssignRouterAccountPrefixesContext = ProviderReadRouterManagementContext & {
  assignments: readonly RouterAccountNameAssignment[];
};
