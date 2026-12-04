/**
 * Single source of truth for how the model pickers group and label providers.
 *
 * Both surfaces -- the chat composer picker (`ModelEffortPicker`) and the
 * full-screen picker (`ModelPickerModal`, shown on the providers/models
 * settings page) -- derive their provider groups from here. The rule that
 * keeps them in lock-step is the OPEN FALLBACK in `resolveProviderFamily`: a
 * provider that isn't in `PROVIDER_FAMILIES` (a newly added provider, a dev
 * fixture like `player-one-dev-fake`) still gets a family, so it is never silently
 * dropped from one picker while showing in the other. Membership filtering
 * (credentials, freshness) happens BEFORE grouping in the callers, so both
 * pickers share one set; this module only decides display + grouping.
 */

import type { AccountKind } from "@/lib/accountKind";
import { PROVIDER_LOGOS } from "@/lib/providerLogos";
import { compareServingProviders, providerOrderRank, type ServingProvider } from "@/lib/providerPreference";
import type { ModelRouterDeclaration, RouterUpstreamInfo } from "@/monitors/hooks";

/** A display family collapses one or more raw provider ids under a single
 *  operator-facing label + brand logo (e.g. `openai` and `openai-codex` both
 *  show as "ChatGPT"; the Google variants all show as "Gemini"). */
export interface ProviderFamily {
  id: string;
  label: string;
  /** Raw provider ids that collapse into this family. */
  providers: string[];
  /** Brand logo asset in /public. Unknown families render a generic dot. */
  logo?: string;
}

// Known families, in display order. `cloud-ollama` collapses into "Ollama",
// the Google variants into "Gemini" -- operators think of each set as one thing.
// OpenAI is deliberately TWO families: the direct API key (`openai`, per-token
// billing) and the ChatGPT subscription (`openai-codex`, OAuth/plan-billed) are
// different provider types, so they get separate groups (they also serve the
// same model ids, so merging them hid which one serves a pick).
export const PROVIDER_FAMILIES: ProviderFamily[] = [
  { id: "anthropic", label: "Claude", providers: ["anthropic"], logo: "/claude-logo.png" },
  { id: "openai", label: "OpenAI", providers: ["openai"], logo: "/chatgpt-logo.png" },
  { id: "openai-codex", label: "ChatGPT", providers: ["openai-codex"], logo: "/chatgpt-logo.png" },
  { id: "google", label: "Gemini", providers: ["google", "gemini", "google-vertex"], logo: "/google-logo.png" },
  // Google Antigravity is its own service with its own third-party quota:
  // never folded into Anthropic or Gemini.
  { id: "google-antigravity", label: "Google Antigravity", providers: ["google-antigravity"], logo: "/google-logo.png" },
  { id: "xai", label: "xAI", providers: ["xai"], logo: "/grok-logo.png" },
  { id: "zai", label: "Z.AI", providers: ["zai", "z-ai"], logo: "/zai-logo.svg" },
  // Kimi is deliberately TWO families, mirroring the OpenAI split: Kimi Code
  // (`kimi`, membership allowance) and Kimi API (`moonshot`, pay as you go) are
  // separate products with non-interchangeable credentials and balances.
  { id: "kimi", label: "Kimi Code", providers: ["kimi", "kimi-code", "kimi-coding"], logo: "/provider-logos/kimi.svg" },
  { id: "moonshot", label: "Kimi API", providers: ["moonshot"], logo: "/provider-logos/kimi.svg" },
  // Xiaomi MiMo is two families for the same reason: the Token Plan
  // (`xiaomi-token-plan`, monthly Credits) and the pay-as-you-go API
  // (`xiaomi`, per token) take separate keys and serve the same model ids.
  { id: "xiaomi-token-plan", label: "Xiaomi MiMo Token Plan", providers: ["xiaomi-token-plan"], logo: "/provider-logos/xiaomi.png" },
  { id: "xiaomi", label: "Xiaomi MiMo API", providers: ["xiaomi"], logo: "/provider-logos/xiaomi.png" },
  // Alibaba Model Studio likewise: the Coding Plan (`modelstudio`, request
  // quota) and pay as you go (`modelstudio-api`, per token) take separate keys.
  { id: "modelstudio", label: "Model Studio Coding Plan", providers: ["modelstudio"], logo: "/provider-logos/modelstudio.svg" },
  { id: "modelstudio-api", label: "Model Studio API", providers: ["modelstudio-api"], logo: "/provider-logos/modelstudio.svg" },
  { id: "volcengine-plan", label: "Volcengine Coding Plan", providers: ["volcengine-plan"], logo: "/provider-logos/volcengine.svg" },
  // MiniMax likewise: the Token Plan (`minimax-portal`, a Subscription Key or
  // sign-in) and pay as you go (`minimax`, per token) take separate keys.
  { id: "minimax-portal", label: "MiniMax Token Plan", providers: ["minimax-portal"], logo: "/provider-logos/minimax.svg" },
  { id: "minimax", label: "MiniMax API", providers: ["minimax"], logo: "/provider-logos/minimax.svg" },
  { id: "qianfan-token-plan", label: "Qianfan Token Plan", providers: ["qianfan-token-plan"], logo: "/provider-logos/qianfan.svg" },
  // OpenCode likewise: Go (`opencode-go`, a subscription with usage limits) and
  // Zen (`opencode`, per token) serve the same model ids on one key.
  { id: "opencode-go", label: "OpenCode Go", providers: ["opencode-go"], logo: "/provider-logos/opencode.svg" },
  { id: "opencode", label: "OpenCode Zen", providers: ["opencode"], logo: "/provider-logos/opencode.svg" },
  { id: "github-copilot", label: "GitHub Copilot", providers: ["github-copilot"], logo: "/provider-logos/github-copilot.svg" },
  { id: "ollama", label: "Ollama", providers: ["ollama", "cloud-ollama"], logo: "/ollama-logo.png" },
  { id: "openrouter", label: "OpenRouter", providers: ["openrouter"], logo: "/provider-logos/openrouter.svg" },
  { id: "deepseek", label: "DeepSeek", providers: ["deepseek"], logo: "/provider-logos/deepseek.svg" },
  { id: "groq", label: "Groq", providers: ["groq"], logo: "/provider-logos/groq.svg" },
  { id: "mistral", label: "Mistral", providers: ["mistral"], logo: "/provider-logos/mistral.svg" },
  { id: "perplexity", label: "Perplexity", providers: ["perplexity"], logo: "/provider-logos/perplexity.svg" },
  // No logo: AWS's marks are not used in the product interface (NO_LOGO in
  // src/test/provider-logos.test.tsx), so the family shows its generic mark.
  { id: "amazon-bedrock", label: "Amazon Bedrock", providers: ["amazon-bedrock", "bedrock", "aws-bedrock"] },
  // Judgement-only (no chat models): listed for its label; its rows only ever
  // show in a picker that includes non-chat specialists.
  { id: "typesafe", label: "TypeSafe", providers: ["typesafe"], logo: "/provider-logos/typesafe.png" },
  // Embedding-only (no chat models): listed for its label on Admin > Embedding
  // Models and its connection on Providers.
  { id: "voyage", label: "Voyage AI", providers: ["voyage"], logo: "/provider-logos/voyage.svg" },
  // Transcription-only (no chat models): listed for its label on Admin > Voice
  // Models' Files list and its connection on Providers, where it transcribes.
  { id: "deepgram", label: "Deepgram", providers: ["deepgram"], logo: "/provider-logos/deepgram.svg" },
  // Voice-only (no chat models): listed for its label on Admin > Voice Models and
  // its connection on Providers, where it speaks, listens and transcribes.
  { id: "elevenlabs", label: "ElevenLabs", providers: ["elevenlabs"], logo: "/provider-logos/elevenlabs.svg" },
  // Search-only (no chat models): listed for their labels on Admin > Web Search
  // and their connections on Providers, where web search runs.
  { id: "brave", label: "Brave Search", providers: ["brave"], logo: "/provider-logos/brave.svg" },
  { id: "exa", label: "Exa", providers: ["exa"], logo: "/provider-logos/exa.svg" },
  { id: "tavily", label: "Tavily", providers: ["tavily"], logo: "/provider-logos/tavily.svg" },
  { id: "firecrawl", label: "Firecrawl", providers: ["firecrawl"], logo: "/provider-logos/firecrawl.svg" },
  { id: "cliproxy", label: "CLIProxyAPI", providers: ["cliproxy"], logo: "/provider-logos/cliproxy.png" },
  { id: "player-one-provider", label: "Player One", providers: ["player-one-provider"], logo: "/icon-192.png" },
  // Voice-only (no chat models): the platform's own transcription, included
  // with Player One. Its name is the runtime's (canon/player-one-voice.ts), which
  // models.purposes also sends as the group's label.
  { id: "player-one-voice", label: "Player One Voice", providers: ["player-one-voice"], logo: "/icon-192.png" },
  // Dev fake-provider (echo models, only present when PLAYER_ONE_DEV_FAKE_PROVIDER=1).
  // Listed here only to give it a friendlier label than the auto-derived
  // "Player One Dev Fake"; the open fallback below would show it regardless.
  { id: "player-one-dev-fake", label: "Player One Development", providers: ["player-one-dev-fake"] },
];

const FAMILY_BY_PROVIDER: Record<string, ProviderFamily> = {};
for (const family of PROVIDER_FAMILIES) {
  for (const provider of family.providers) FAMILY_BY_PROVIDER[provider] = family;
}

/** Turn a raw provider id into a readable label: "player-one-dev-fake" -> "Player One Dev Fake". */
export function prettifyProviderId(id: string): string {
  return (
    id
      .split(/[-_/]/)
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" ") || id
  );
}

/**
 * Resolve any raw provider id to a family. Unknown providers get a synthesized
 * family (prettified label, and the provider's logo when the brand map has
 * one) so they are NEVER dropped from a picker -- this is the open fallback
 * that keeps both pickers showing the same set.
 */
export function resolveProviderFamily(provider: string): ProviderFamily {
  const logo = PROVIDER_LOGOS[provider]?.src;
  return (
    FAMILY_BY_PROVIDER[provider] ?? {
      id: provider,
      label: prettifyProviderId(provider),
      providers: [provider],
      ...(logo ? { logo } : {}),
    }
  );
}

/**
 * How the operator ranks providers, for the pickers' group order. `providerOrder`
 * is the routing store's (the Accounts page writes it); `isSubscriptionProvider`
 * says whether a provider's models are plan-billed here.
 */
export type OperatorProviderRanking = {
  providerOrder: readonly string[];
  isSubscriptionProvider: (provider: string) => boolean;
};

/**
 * A group in a picker. Most are a provider family. A router's rows are grouped
 * by the service behind them instead (router plan v2, B2): one group per
 * (router, upstream), labelled with the upstream ("Antigravity"), wearing its
 * company's logo, and naming the router on a second line ("via CLIProxyAPI").
 */
export interface ModelFamily extends ProviderFamily {
  /** Set on a router's group: the router it is reached through, which keeps serving and billing every pick. */
  router?: { provider: string; label: string };
  /** On a router's group: the upstream's kind, or "other" for rows the router names no known upstream for. */
  upstreamKind?: RouterUpstreamInfo["kind"] | "other";
  /** Whose mark the logo is: the company behind a router's group. Absent on a provider family (its own id). */
  logoId?: string;
}

/** Ids of a router's groups: `<router provider>/<upstream id>`, and `<router provider>/*` for "Other". A provider id
 *  never holds a slash and an upstream id never holds a star, so no group id meets a provider family's, and the
 *  router's Antigravity group never meets Arc's own direct Antigravity provider. These ids live in memory only:
 *  upstream ids change with the router's source, so nothing saved is keyed on them. */
const ROUTER_OTHER_ID = "*";

function routerGroupId(provider: string, upstreamId: string): string {
  return `${normaliseProviderId(provider)}/${upstreamId}`;
}

/** The router declaration a row's provider has, if any (provider ids compare normalised). */
function routerFor(
  provider: string,
  routers: readonly ModelRouterDeclaration[] | undefined,
): ModelRouterDeclaration | undefined {
  if (!routers?.length) return undefined;
  const id = normaliseProviderId(provider);
  return routers.find((router) => normaliseProviderId(router.provider) === id);
}

/**
 * The groups a row shows in, for both pickers. A row of a provider with no
 * router declaration is in its provider family (`resolveProviderFamily`), as
 * before. A router's row is in one group per upstream that serves it, read from
 * the row's own `upstreams` (never from the declaration's model list, which also
 * names rows models.list left out): usually one, two or more when the router
 * picks which account runs it. A router row with no upstream the declaration
 * knows goes under "Other" inside its router. A router whose upstreams are all
 * `included` (Player One Provider) is one plan, so it stays one group.
 */
export function resolveModelFamily(
  row: { provider: string; upstreams?: readonly string[] },
  routers?: readonly ModelRouterDeclaration[],
): ModelFamily[] {
  const own = resolveProviderFamily(row.provider);
  const router = routerFor(row.provider, routers);
  if (!router || router.upstreams.length === 0 || router.upstreams.every((u) => u.kind === "included")) {
    return [own];
  }
  const via = { provider: normaliseProviderId(row.provider), label: own.label };
  const byId = new Map(router.upstreams.map((upstream) => [upstream.id, upstream] as const));
  const served = [...new Set(row.upstreams ?? [])]
    .map((id) => byId.get(id))
    .filter((upstream): upstream is RouterUpstreamInfo => upstream !== undefined);
  if (served.length === 0) {
    return [{ id: routerGroupId(row.provider, ROUTER_OTHER_ID), label: "Other", providers: [row.provider], router: via, upstreamKind: "other" }];
  }
  return served.map((upstream) => {
    const company = resolveProviderFamily(upstream.company);
    const cleanLabel = upstream.label.replace(/(?::|\s*\(?|\b)via:[a-z0-9_-]+(?::[a-z0-9_-]+)+\)?/gi, "").replace(/\s{2,}/g, " ").trim() || upstream.label;
    return {
      id: routerGroupId(row.provider, upstream.id),
      label: cleanLabel,
      providers: [row.provider],
      ...(company.logo ? { logo: company.logo, logoId: upstream.company } : {}),
      router: via,
      upstreamKind: upstream.kind,
    };
  });
}

/**
 * Whether a group is the very service a row's "via" tag names (the router's
 * Antigravity group, for a row Antigravity serves): the tag would only repeat
 * the group's heading there. `upstream.kind` carries the upstream's id since
 * B-1, and a provider family's id never holds a slash, so only that router
 * group matches.
 */
export function groupNamesRowUpstream(
  groupId: string,
  row: { provider: string; upstream?: { kind?: string } },
): boolean {
  const upstreamId = row.upstream?.kind;
  return !!upstreamId && groupId === routerGroupId(row.provider, upstreamId);
}

/** Whether the router picks which of its accounts runs this row: more than one upstream it declares serves it. */
export function routerPicksAccount(
  row: { provider: string; upstreams?: readonly string[] },
  routers?: readonly ModelRouterDeclaration[],
): boolean {
  return resolveModelFamily(row, routers).filter((family) => family.router).length > 1;
}

/** A router group's account kind, when its upstream says (a plan, a key, included); undefined when the router can't tell. */
export function upstreamAccountKind(family: Pick<ModelFamily, "upstreamKind">): AccountKind | undefined {
  const kind = family.upstreamKind;
  return kind === "subscription" || kind === "api" || kind === "included" ? kind : undefined;
}

/** Inside one router: plans before keys, a plan the router can't name after both, "Other" last; then by label. */
const ROUTER_KIND_RANK: Record<NonNullable<ModelFamily["upstreamKind"]>, number> = {
  subscription: 0,
  included: 1,
  api: 2,
  unknown: 3,
  other: 4,
};

/** Whether a router's group is plan-billed: its upstream's own kind when the router says, else the router account's. */
function routerGroupSubscription(family: ModelFamily, isSubscriptionProvider: (provider: string) => boolean): boolean {
  if (family.upstreamKind === "subscription") return true;
  if (family.upstreamKind === "api") return false;
  return isSubscriptionProvider(family.router!.provider);
}

/**
 * Group models into ordered families. Families come in the operator's
 * provider order when `ranking` is given (a family ranks by its best-ranked
 * provider, and a subscription family before a per-token one the order leaves
 * level with it), and otherwise, and between families the rule leaves level,
 * in the built-in order (known families in declared order, then unknown ones
 * alphabetically). With `routers` (models.list's block), a router's rows are
 * grouped by the service behind them (`resolveModelFamily`): its groups rank
 * together at the router's own place, a router missing from the order after
 * every ordered provider, and inside it plans before API keys. A row two of a
 * router's upstreams serve is in both groups. Nothing is filtered out here --
 * callers apply credential / freshness filters before grouping so the two
 * pickers share one membership rule.
 */
export function groupModelsByFamily<T extends { provider: string; upstreams?: readonly string[] }>(
  models: T[],
  ranking?: OperatorProviderRanking,
  routers?: readonly ModelRouterDeclaration[],
): { family: ModelFamily; models: T[] }[] {
  const byFamily = new Map<string, { family: ModelFamily; models: T[] }>();
  for (const m of models) {
    for (const family of resolveModelFamily(m, routers)) {
      const bucket = byFamily.get(family.id);
      if (bucket) bucket.models.push(m);
      else byFamily.set(family.id, { family, models: [m] });
    }
  }
  // A router's groups take the router's place: its family in the built-in order, its id in the operator's.
  const placeOf = (family: ModelFamily): ProviderFamily =>
    family.router ? resolveProviderFamily(family.router.provider) : family;
  const order = new Map(PROVIDER_FAMILIES.map((f, i) => [f.id, i] as const));
  const builtIn = (a: { family: ModelFamily }, b: { family: ModelFamily }) => {
    const pa = placeOf(a.family);
    const pb = placeOf(b.family);
    const ai = order.get(pa.id);
    const bi = order.get(pb.id);
    if (ai !== undefined && bi !== undefined && ai !== bi) return ai - bi;
    if (ai !== undefined && bi === undefined) return -1; // known families before unknown
    if (bi !== undefined && ai === undefined) return 1;
    if (pa.id !== pb.id) return pa.label.localeCompare(pb.label); // unknown: alphabetical
    return withinRouter(a.family, b.family);
  };
  const withinRouter = (a: ModelFamily, b: ModelFamily): number => {
    if (!a.router || !b.router) return 0;
    const byKind = ROUTER_KIND_RANK[a.upstreamKind ?? "unknown"] - ROUTER_KIND_RANK[b.upstreamKind ?? "unknown"];
    return byKind || a.label.localeCompare(b.label);
  };
  if (!ranking) {
    return [...byFamily.values()].sort(builtIn);
  }
  // A router ranks as one unit: its own place in the order, a plan when any of its groups is one.
  const unitOf = (family: ModelFamily): string => (family.router ? `router:${family.router.provider}` : family.id);
  const serving = new Map<string, ServingProvider>();
  for (const group of byFamily.values()) {
    const unit = unitOf(group.family);
    const providers = [...new Set(group.models.map((m) => m.provider))];
    const best = providers.reduce((a, b) =>
      providerOrderRank(b, ranking.providerOrder) < providerOrderRank(a, ranking.providerOrder) ? b : a,
    );
    const subscription = group.family.router
      ? routerGroupSubscription(group.family, ranking.isSubscriptionProvider)
      : providers.some((provider) => ranking.isSubscriptionProvider(provider));
    const seen = serving.get(unit);
    serving.set(unit, { provider: seen?.provider ?? best, subscription: (seen?.subscription ?? false) || subscription });
  }
  return [...byFamily.values()].sort(
    (a, b) =>
      compareServingProviders(serving.get(unitOf(a.family))!, serving.get(unitOf(b.family))!, ranking.providerOrder) ||
      builtIn(a, b),
  );
}

/* -------------------------------------------------------------------------- */
/* Unclassified models                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Whether a row is in the catalogue: it carries the catalogue's grades. Every
 * catalogue row has `capabilities` (a router row gets them when it maps to a
 * catalogue row), and a model a provider or router only listed has none, which
 * is also why it shows no grades, "?" for its window and the reasoning warning.
 */
export function isCataloguedModel(model: { capabilities?: Record<string, unknown> }): boolean {
  return !!model.capabilities && Object.keys(model.capabilities).length > 0;
}

/** The words for the fold that holds a group's models the catalogue does not know, shared by both pickers. */
export const UNCLASSIFIED_MODELS = {
  label: "More models",
  title: "Models this provider lists that Arc's catalogue doesn't know yet: no grades, window or effort to go on. They still work.",
} as const;

/**
 * A group's rows for the pickers (Frank, 30 Nov): the catalogue's models in the
 * main list, then a closed "More models (n)" fold holding the ones it does not
 * know, each part in the order given. A model in use (the chat's pick, its pin,
 * the routed model) is never folded: it stays in the main list, muted. A group
 * with no catalogue models shows them all in the main list, muted, with no fold.
 */
export function splitUnclassified<T extends { capabilities?: Record<string, unknown> }>(
  models: readonly T[],
  inUse: (model: T) => boolean = () => false,
): { main: T[]; folded: T[] } {
  if (!models.some(isCataloguedModel)) return { main: [...models], folded: [] };
  const main: T[] = [];
  const folded: T[] = [];
  for (const model of models) {
    if (isCataloguedModel(model) || inUse(model)) main.push(model);
    else folded.push(model);
  }
  return { main, folded };
}

/* -------------------------------------------------------------------------- */
/* Subscription billing                                                       */
/* -------------------------------------------------------------------------- */

// Whether a model is served under a SUBSCRIPTION plan (flat-rate; using it
// does not add per-token API costs) -- a property of the provider AND the
// connected credential, not of the model row itself. The catalogue says which,
// in the provider file's `account` block, which the gateway attaches to every
// onboard.status row as `catalogueAccount`:
//   - `plan: "always"`: every account of the provider is on a plan; with
//     `planUnlessDeclined`, every account but one the operator unticked (the
//     row's own `accountPlanDeclined`);
//   - `plan: "oauth"`: a sign-in is a plan, an API key is per token; a
//     sign-in is an OAuth credential or a static sign-in token (`token`, such
//     as a Claude setup token);
//   - `accountPlan: true`: an account the operator marked on a plan when
//     connecting it (the row's own `accountPlan`) is one.
// The runtime answers the same question from the same fields
// (agents/model-billing.ts), and prices such a turn at $0
// (agents/account-plan-cost.ts). No list of provider ids lives here.
// Routing should STRONGLY prefer subscription-served models -- the same model
// answer costs real dollars on an API key and nothing extra on a plan.

/**
 * The credential types that are a sign-in: OAuth, or a static sign-in token
 * (such as a Claude setup token). A copy of the runtime canon's
 * `SIGN_IN_CREDENTIAL_TYPES` (runtime/src/canon/account-plan.ts), pinned to it
 * by src/test/sign-in-types-anchor.test.ts.
 */
export const SIGN_IN_CREDENTIAL_TYPES: readonly string[] = ["oauth", "token"];

/** What the subscription answer reads about one credential: an onboard.status row, or the parts of one. */
export interface BillingEvidence {
  /** The credential type (`oauth`, `api_key`, `token`); absent on env rows, `api_key` on config rows. */
  type?: string;
  /** The operator marked this account on a plan when connecting it. */
  accountPlan?: boolean;
  /** The operator unticked "this account is on a plan" for this account. */
  accountPlanDeclined?: boolean;
  /** The provider's catalogue account block, as the gateway attaches it; read defensively. */
  catalogueAccount?: unknown;
}

/** The plan fields of a catalogue account block off the wire. */
function catalogueBilling(account: unknown): {
  plan?: "always" | "oauth";
  accountPlan: boolean;
  planUnlessDeclined: boolean;
} {
  if (!account || typeof account !== "object" || Array.isArray(account)) {
    return { accountPlan: false, planUnlessDeclined: false };
  }
  const { plan, accountPlan, planUnlessDeclined } = account as {
    plan?: unknown;
    accountPlan?: unknown;
    planUnlessDeclined?: unknown;
  };
  return {
    ...(plan === "always" || plan === "oauth" ? { plan } : {}),
    accountPlan: accountPlan === true,
    planUnlessDeclined: planUnlessDeclined === true,
  };
}

export function isSubscriptionServed(evidence: BillingEvidence | undefined): boolean {
  const billing = catalogueBilling(evidence?.catalogueAccount);
  if (billing.plan === "always") return !(billing.planUnlessDeclined && evidence?.accountPlanDeclined === true);
  if (billing.plan === "oauth" && SIGN_IN_CREDENTIAL_TYPES.includes(evidence?.type ?? "")) return true;
  return billing.accountPlan && evidence?.accountPlan === true;
}

/**
 * How much a credential row tells us about how a provider is billed.
 *
 * `onboard.status` can return SEVERAL rows for one provider -- a stored OAuth
 * profile plus, say, an `ANTHROPIC_API_KEY` picked up from the environment.
 * The env row carries no `type`, so it says nothing about billing; the OAuth
 * row says "subscription". Both describe the same provider and only one of them
 * can win the lookup.
 */
function credentialRank(row: { source?: string; type?: string; accountPlan?: boolean }): number {
  // Env and config rows never establish a billing story and must never negate
  // one: they carry no `type` at all. They fill in only when the provider has
  // no profile row -- agreed seam with the server half of #524.
  if (row.source && row.source !== "profile") return 0;
  // The rows that can prove a subscription: a sign-in (OAuth, or a static
  // sign-in token), or an account the operator marked on a plan.
  if (SIGN_IN_CREDENTIAL_TYPES.includes(row.type ?? "") || row.accountPlan === true) return 3;
  if (row.type === "api_key" || row.type === "api-key") return 2;
  if (row.type) return 1; // some other typed profile row
  return 0.5; // a profile row with no type still beats an env row
}

/** Provider ids are compared normalised. Operators can name profiles, and an
 *  id that differs only by case or padding is the same provider -- the alias
 *  trap that has bitten the off-state surfaces before. */
function normaliseProviderId(provider: string): string {
  return provider.trim().toLowerCase();
}

/**
 * Collapse `onboard.status` rows to one per provider, keeping the row that
 * knows the most about how the provider is billed.
 *
 * This was LAST-WINS in two places, and #524 is what that costs: an env
 * `ANTHROPIC_API_KEY` appended after a Claude Max OAuth profile overwrote it,
 * so a lone Max subscription rendered as non-subscription across the pickers.
 * The env row did not contradict the OAuth row; it simply knew less and arrived
 * later.
 *
 * Ties keep the FIRST row, so ordering is otherwise untouched -- this only ever
 * refuses to let a less informative row displace a more informative one.
 *
 * Shared rather than copied, deliberately: the same collapse exists in the
 * full-screen picker and the composer popover, and a rule implemented twice is
 * a rule that drifts.
 */
export function collapseProviderRows<T extends { provider: string; source?: string; type?: string; accountPlan?: boolean }>(
  rows: readonly T[] | null | undefined,
): Map<string, T> {
  const map = new Map<string, T>();
  for (const row of rows ?? []) {
    const key = normaliseProviderId(row.provider);
    const existing = map.get(key);
    if (!existing || credentialRank(row) > credentialRank(existing)) {
      map.set(key, row);
    }
  }
  return map;
}

/** Read a collapsed map. Goes through the same normalisation the keys were
 *  built with, so a caller cannot miss a row by case alone. */
export function providerRow<T>(map: Map<string, T>, provider: string): T | undefined {
  return map.get(normaliseProviderId(provider));
}

/**
 * Operator-facing label for the account type serving a model. Keep this next
 * to `isSubscriptionServed` so every model surface shares the same billing
 * distinction instead of growing its own provider/auth mapping. `evidence` is
 * the credential (its type) and its provider's catalogue account block.
 */
export function providerAccountTypeLabel(provider: string, evidence?: BillingEvidence): string {
  const family = resolveProviderFamily(provider);
  const credentialType = evidence?.type;
  if (isSubscriptionServed(evidence)) return `${family.label} subscription`;
  if (credentialType === "api_key" || credentialType === "api-key") {
    // The subscription brand is Claude; direct usage is sold as the Anthropic API.
    if (provider === "moonshot") return family.label;
    const apiLabel = provider === "anthropic" ? "Anthropic" : family.label;
    return `${apiLabel} API`;
  }
  if (credentialType === "oauth") return `${family.label} OAuth`;
  if (credentialType === "token") return `${family.label} token`;
  return family.label;
}

/* -------------------------------------------------------------------------- */
/* Model name display                                                         */
/* -------------------------------------------------------------------------- */

/**
 * Rejoin a version that the hyphen split into two: "<family>-5-1" is version
 * 5.1, not 5 and 1.
 *
 * Deliberately narrow. It fires once, on the FIRST pair of short number
 * tokens, and only when nothing numeric came before them -- so a dated
 * snapshot id ("<family>-2024-12-17") is left exactly as it was rather than
 * being read as a release number. A run of three or more numbers is a date or
 * a build stamp, never a version, so it is left alone too.
 */
function joinVersionParts(words: string[]): string[] {
  const isShort = (w: string) => /^\d{1,2}$/.test(w);
  const start = words.findIndex(isShort);
  if (start < 0) return words;
  // Anything numeric earlier means this is not the version: leave it be.
  if (words.slice(0, start).some((w) => /\d/.test(w))) return words;
  if (!isShort(words[start + 1] ?? "")) return words;
  if (isShort(words[start + 2] ?? "")) return words;
  return [
    ...words.slice(0, start),
    `${words[start]}.${words[start + 1]}`,
    ...words.slice(start + 2),
  ];
}

/**
 * Turn a raw model id into a human title, for a row with no name of its own
 * (a model a provider's live listing returned, whose name is its id):
 *   family3:12b      -> Family 3 12B
 *   abc-5.3-coder    -> ABC 5.3 Coder
 *   family-name-5-1  -> Family Name 5.1
 * A word of up to three letters renders uppercase, as an initialism would.
 */
export function prettifyModelId(id: string): string {
  const [base, size] = id.split(":");
  const words = base
    // Space between a trailing letter and a leading digit ("family3" -> "family 3").
    .replace(/([a-z])(\d)/gi, "$1 $2")
    .replace(/-/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => {
      // Version markers (v4, k2) stay lowercase so they read as semver tags.
      if (/^[vk]\d/i.test(w)) return w.toLowerCase();
      // Pure short tokens (<= 3 letters, no digits) usually want uppercase.
      if (w.length <= 3 && !/\d/.test(w)) return w.toUpperCase();
      return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
    });
  const cleaned = joinVersionParts(words).join(" ");
  return size ? `${cleaned} ${size.toUpperCase()}` : cleaned;
}

const TRAILING_EFFORT_BRACKET_RE =
  /(?:\s*(?:\(\s*(?:off|minimal|low|medium|high|xhigh|extra\s*high|max|adaptive|thinking)\s*\)|\[\s*(?:off|minimal|low|medium|high|xhigh|extra\s*high|max|adaptive|thinking)\s*\]))+$/iu;
const TRAILING_ID_EFFORT_SUFFIX_RE =
  /(?:\((?:off|minimal|low|medium|high|xhigh|max|adaptive)\)|-(?:minimal|low|medium|high|xhigh|max))$/iu;

/**
 * Strip trailing effort words in parentheses or brackets (`(High)`, `(XHigh)`,
 * `(Medium)`, `(Low)`, `(Thinking)`, `[high]`) from a model name while keeping
 * non-effort qualifiers (`(Tiered)`, `(Nano Banana 2)`, `(Custom Tools)`).
 */
export function stripEffortFromModelName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return trimmed;
  const cleaned = trimmed.replace(TRAILING_EFFORT_BRACKET_RE, "").trim();
  return cleaned || trimmed;
}

/**
 * Display title for a model row, shared by both pickers. The catalogue's
 * `name` is the title: it carries the dots and spacing an id cannot
 * reconstruct, and the catalogue owns how a model is named. A row whose name
 * is only its id gets a title derived from the id; the raw id is still shown
 * beneath the title in the picker. Effort words never appear in model names.
 */
export function displayModelName(model: { id: string; name?: string; provider?: string }): string {
  if (model.name && model.name.trim() && model.name !== model.id) {
    return stripEffortFromModelName(model.name);
  }
  const baseId = model.id.trim().replace(TRAILING_ID_EFFORT_SUFFIX_RE, "") || model.id;
  return stripEffortFromModelName(prettifyModelId(baseId));
}

/* -------------------------------------------------------------------------- */
/* Ollama sort                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Sort comparator for the Ollama family (local Ollama and Ollama Cloud), where
 * operators pick by capacity: largest context window first, then the
 * catalogue's release date (newest first), then id as a stable tiebreak.
 */
export function compareOllamaModels(
  a: { id: string; contextWindow?: number; releasedAt?: string },
  b: { id: string; contextWindow?: number; releasedAt?: string },
): number {
  const ca = a.contextWindow ?? 0;
  const cb = b.contextWindow ?? 0;
  if (cb !== ca) return cb - ca; // largest context first
  const byRelease = compareModelsByRelease(a, b);
  if (byRelease !== 0) return byRelease;
  return a.id.localeCompare(b.id);
}

/* -------------------------------------------------------------------------- */
/* Release-date sort                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Newest-first within a family, by the catalogue's `releasedAt` (ISO
 * YYYY-MM-DD). A dated row sorts before an undated one, and two undated rows
 * keep the order the gateway sent them in: the catalogue's own order for a
 * curated provider, the provider's listing order otherwise. The id is never
 * read. A release date is a catalogue fact, and guessing one from the shape
 * of an id is model knowledge in code.
 *
 * Shared by the chat picker (`ModelEffortPicker`), the settings picker
 * (`ModelPickerModal`) and the failure escape-hatch chips (`ErrorBubbleCard`)
 * so all three rank a family identically: the model at index 0 is the
 * family's newest row in each surface.
 */
export function compareModelsByRelease(
  a: { releasedAt?: string },
  b: { releasedAt?: string },
): number {
  if (a.releasedAt && b.releasedAt) {
    return b.releasedAt.localeCompare(a.releasedAt);
  }
  if (a.releasedAt && !b.releasedAt) return -1;
  if (!a.releasedAt && b.releasedAt) return 1;
  return 0; // stable: the gateway's order
}

// ---------------------------------------------------------------------------
// Model display helpers (relocated from the deleted modelMeta.ts). The runtime
// catalogue is now the sole source of per-model metadata -- tagline /
// description / releasedAt arrive over the wire on each ModelChoice. These are
// the remaining pure presentation helpers that aren't data.
// ---------------------------------------------------------------------------

// Shown on models whose catalogue entry has `reasoning === false`. These lack a
// thinking/reasoning mode, so they are a poor fit for general agentic work
// (planning, long tool-use loops) even when capable on narrow coding tasks.
export const NON_REASONING_AGENTIC_WARNING =
  "No reasoning mode -- weak for general agentic use. Best kept for specific coding or single-shot tasks.";

/**
 * Format an ISO release date for display.
 *  - "long"  -> "28 May 2026"  (adder detail)
 *  - "short" -> "May 2026"      (compact chip)
 * Returns "" for a missing/unparseable date. Uses UTC so the day doesn't shift.
 */
export function formatReleaseDate(iso: string | undefined, style: "long" | "short" = "long"): string {
  if (!iso) return "";
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return "";
  const [, y, mo, d] = m;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const month = months[Number(mo) - 1] ?? "";
  if (style === "short") return `${month} ${y}`;
  return `${Number(d)} ${month} ${y}`;
}
