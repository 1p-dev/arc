/**
 * Single source of truth for how the model pickers group and label providers.
 *
 * Both surfaces -- the chat composer popover (`ModelMenuPopover`) and the
 * full-screen picker (`ModelPickerModal`, shown on the providers/models
 * settings page) -- derive their provider groups from here. The rule that
 * keeps them in lock-step is the OPEN FALLBACK in `resolveProviderFamily`: a
 * provider that isn't in `PROVIDER_FAMILIES` (a newly added provider, a dev
 * fixture like `easy-dev-fake`) still gets a family, so it is never silently
 * dropped from one picker while showing in the other. Membership filtering
 * (credentials, freshness) happens BEFORE grouping in the callers, so both
 * pickers share one set; this module only decides display + grouping.
 */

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
// different provider types, so they get separate groups (they also share gpt-5.x
// model ids, so merging them hid which one serves a pick).
export const PROVIDER_FAMILIES: ProviderFamily[] = [
  { id: "anthropic", label: "Claude", providers: ["anthropic"], logo: "/claude-logo.png" },
  { id: "openai", label: "OpenAI", providers: ["openai"], logo: "/chatgpt-logo.png" },
  { id: "openai-codex", label: "ChatGPT", providers: ["openai-codex"], logo: "/chatgpt-logo.png" },
  { id: "google", label: "Gemini", providers: ["google", "gemini", "google-vertex"], logo: "/google-logo.png" },
  { id: "xai", label: "xAI", providers: ["xai"], logo: "/grok-logo.png" },
  { id: "zai", label: "Z.AI", providers: ["zai", "z-ai"], logo: "/zai-logo.svg" },
  // Kimi is deliberately TWO families, mirroring the OpenAI split: Kimi Code
  // (`kimi`, membership allowance) and Kimi API (`moonshot`, pay as you go) are
  // separate products with non-interchangeable credentials and balances.
  { id: "kimi", label: "Kimi Code", providers: ["kimi", "kimi-code", "kimi-coding"], logo: "/kimi-logo.svg" },
  { id: "moonshot", label: "Kimi API", providers: ["moonshot"], logo: "/kimi-logo.svg" },
  { id: "ollama", label: "Ollama", providers: ["ollama", "cloud-ollama"], logo: "/ollama-logo.png" },
  { id: "openrouter", label: "OpenRouter", providers: ["openrouter"] },
  { id: "deepseek", label: "DeepSeek", providers: ["deepseek"] },
  { id: "groq", label: "Groq", providers: ["groq"] },
  { id: "mistral", label: "Mistral", providers: ["mistral"] },
  // Judgement-only (no chat models): listed for its label; its rows only ever
  // show in a picker that includes non-chat specialists.
  { id: "typesafe", label: "TypeSafe", providers: ["typesafe"] },
  // Dev fake-provider (echo models, only present when EASY_DEV_FAKE_PROVIDER=1).
  // Listed here only to give it a friendlier label than the auto-derived
  // "Easy Dev Fake"; the open fallback below would show it regardless.
  { id: "easy-dev-fake", label: "Easy Development", providers: ["easy-dev-fake"] },
];

const FAMILY_BY_PROVIDER: Record<string, ProviderFamily> = {};
for (const family of PROVIDER_FAMILIES) {
  for (const provider of family.providers) FAMILY_BY_PROVIDER[provider] = family;
}

/** Turn a raw provider id into a readable label: "easy-dev-fake" -> "Easy Dev Fake". */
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
 * family (prettified label, no logo) so they are NEVER dropped from a picker --
 * this is the open fallback that keeps both pickers showing the same set.
 */
export function resolveProviderFamily(provider: string): ProviderFamily {
  return (
    FAMILY_BY_PROVIDER[provider] ?? {
      id: provider,
      label: prettifyProviderId(provider),
      providers: [provider],
    }
  );
}

/**
 * Group models into ordered families: known families first (in declared
 * order), then any unknown-provider families (alphabetical by label). Empty
 * families are dropped. Nothing is filtered out here -- callers apply
 * credential / freshness filters before grouping so the two pickers share one
 * membership rule.
 */
export function groupModelsByFamily<T extends { provider: string }>(
  models: T[],
): { family: ProviderFamily; models: T[] }[] {
  const byFamily = new Map<string, { family: ProviderFamily; models: T[] }>();
  for (const m of models) {
    const family = resolveProviderFamily(m.provider);
    const bucket = byFamily.get(family.id);
    if (bucket) bucket.models.push(m);
    else byFamily.set(family.id, { family, models: [m] });
  }
  const order = new Map(PROVIDER_FAMILIES.map((f, i) => [f.id, i] as const));
  return [...byFamily.values()].sort((a, b) => {
    const ai = order.get(a.family.id);
    const bi = order.get(b.family.id);
    if (ai !== undefined && bi !== undefined) return ai - bi;
    if (ai !== undefined) return -1; // known families before unknown
    if (bi !== undefined) return 1;
    return a.family.label.localeCompare(b.family.label); // unknown: alphabetical
  });
}

/* -------------------------------------------------------------------------- */
/* Subscription billing                                                       */
/* -------------------------------------------------------------------------- */

// Whether a model is served under a SUBSCRIPTION plan (flat-rate; using it
// does not add per-token API costs) -- a property of the provider AND the
// connected credential, not of the model row itself:
//   - openai-codex only works against a ChatGPT subscription;
//   - cloud-ollama is Ollama's flat monthly plan (catalogue cost is zero);
//   - kimi is the Kimi Code coding subscription (plan quota, catalogue cost zero);
//   - anthropic / xai are subscriptions when connected via OAuth
//     (Claude Pro/Max, X Premium/SuperGrok) but per-token via API key.
// Routing should STRONGLY prefer subscription-served models -- the same model
// answer costs real dollars on an API key and nothing extra on a plan.
const ALWAYS_SUBSCRIPTION_PROVIDERS = new Set([
  "openai-codex",
  "cloud-ollama",
  "kimi",
  "kimi-code",
  "kimi-coding",
]);
const OAUTH_SUBSCRIPTION_PROVIDERS = new Set(["anthropic", "xai"]);

export function isSubscriptionServed(provider: string, credentialType?: string): boolean {
  if (ALWAYS_SUBSCRIPTION_PROVIDERS.has(provider)) return true;
  return OAUTH_SUBSCRIPTION_PROVIDERS.has(provider) && credentialType === "oauth";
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
function credentialRank(row: { source?: string; type?: string }): number {
  // Env and config rows never establish a billing story and must never negate
  // one: they carry no `type` at all. They fill in only when the provider has
  // no profile row -- agreed seam with the server half of #524.
  if (row.source && row.source !== "profile") return 0;
  if (row.type === "oauth") return 3; // the row that can prove a subscription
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
export function collapseProviderRows<T extends { provider: string; source?: string; type?: string }>(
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
 * distinction instead of growing its own provider/auth mapping.
 */
export function providerAccountTypeLabel(provider: string, credentialType?: string): string {
  const family = resolveProviderFamily(provider);
  if (isSubscriptionServed(provider, credentialType)) return `${family.label} subscription`;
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

// Tokens that render fully uppercase when prettifying a raw model id.
const KNOWN_ACRONYMS = /^(gpt|oss|glm|llm|api|hf|ai|m)$/i;

/**
 * Turn a raw model id into a human title:
 *   gemma3:12b        -> Gemma 3 12B
 *   gpt-5.3-codex     -> GPT 5.3 Codex
 *   kimi-k2-thinking  -> Kimi k2 Thinking
 *   claude-fable-5-1  -> Claude Fable 5.1
 * Used when the catalogue gives no curated name (or only a raw id-like one).
 */
/**
 * Rejoin a version that the hyphen split into two: "claude-fable-5-1" is Fable
 * 5.1, not Fable 5 1.
 *
 * Deliberately narrow. It fires once, on the FIRST pair of short number
 * tokens, and only when nothing numeric came before them -- so a dated
 * snapshot id ("o1-2024-12-17") is left exactly as it was rather than being
 * read as a release number. A run of three or more numbers is a date or a
 * build stamp, never a version, so it is left alone too.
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

export function prettifyModelId(id: string): string {
  const [base, size] = id.split(":");
  const words = base
    // Space between a trailing letter and a leading digit ("gemma3" -> "Gemma 3").
    .replace(/([a-z])(\d)/gi, "$1 $2")
    .replace(/-/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => {
      if (KNOWN_ACRONYMS.test(w)) return w.toUpperCase();
      // Version markers (v4, k2) stay lowercase so they read as semver tags.
      if (/^[vk]\d/i.test(w)) return w.toLowerCase();
      // Pure short tokens (<= 3 letters, no digits) usually want uppercase.
      if (w.length <= 3 && !/\d/.test(w)) return w.toUpperCase();
      return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
    });
  const cleaned = joinVersionParts(words).join(" ");
  return size ? `${cleaned} ${size.toUpperCase()}` : cleaned;
}

/**
 * Display title for a model row, shared by both pickers. Trusts a hand-curated
 * catalogue `name` (e.g. "Claude Opus 4.8", "Gemini 3 Pro Preview") because it
 * carries dots/spacing the id can't reconstruct. EXCEPT OpenAI / Codex: their
 * catalogue names are inconsistently cased and hyphenated ("gpt-5.5" vs
 * "GPT-5.4"), so we derive a clean "GPT 5.5" / "GPT 5.3 Codex" from the id
 * instead -- the raw id is still shown beneath the title in the picker.
 */
export function displayModelName(model: { id: string; name?: string; provider?: string }): string {
  if (model.provider === "openai" || model.provider === "openai-codex" || /^gpt[-.]/i.test(model.id)) {
    return prettifyModelId(model.id);
  }
  if (model.name && model.name.trim() && model.name !== model.id) {
    return model.name;
  }
  return prettifyModelId(model.id);
}

/* -------------------------------------------------------------------------- */
/* Ollama (catalogue-driven) sort                                             */
/* -------------------------------------------------------------------------- */

/** The model number in an ollama id: the last numeric token before any `:size`
 *  suffix. "kimi-k2.6" -> 2.6, "glm-5.1" -> 5.1, "qwen3.5:397b" -> 3.5,
 *  "deepseek-v4-pro" -> 4, "ministral-3:14b" -> 3. */
function ollamaModelNumber(id: string): number {
  const base = id.split(":")[0];
  const matches = base.match(/\d+(?:\.\d+)?/g);
  return matches && matches.length ? Number(matches[matches.length - 1]) : 0;
}

/**
 * Sort comparator for catalogue-driven providers (Ollama Cloud), where there's
 * no curated tier so operators pick by capacity/recency: largest context window
 * first, then highest model number (kimi-k2.6 before k2.5, glm-5.1 before glm-5),
 * then id as a stable tiebreak.
 */
export function compareOllamaModels(
  a: { id: string; contextWindow?: number },
  b: { id: string; contextWindow?: number },
): number {
  const ca = a.contextWindow ?? 0;
  const cb = b.contextWindow ?? 0;
  if (cb !== ca) return cb - ca; // largest context first
  const va = ollamaModelNumber(a.id);
  const vb = ollamaModelNumber(b.id);
  if (vb !== va) return vb - va; // highest model number next
  return a.id.localeCompare(b.id);
}

/* -------------------------------------------------------------------------- */
/* Curated-tier (Claude / GPT / Gemini / ...) sort                            */
/* -------------------------------------------------------------------------- */

function extractModelIdVersion(id: string): number {
  // Claude pattern: "*-MAJOR-MINOR" (e.g. claude-opus-4-8, claude-haiku-4-5-20251001).
  const claudeMatch = id.match(/-(\d+)-(\d+)(?:-|$)/);
  if (claudeMatch) {
    return Number(claudeMatch[1]) + Number(claudeMatch[2]) / 100;
  }
  // GPT / Gemma / others: "*-MAJOR.MINOR" (e.g. gpt-5.5, gpt-5.4-pro, glm-4.6).
  const dottedMatch = id.match(/-(\d+(?:\.\d+)?)/);
  if (dottedMatch) {
    return Number(dottedMatch[1]);
  }
  return 0;
}

/**
 * Newest-first within a curated family. Prefer the catalogue's `releasedAt`
 * (ISO YYYY-MM-DD), then fall back to a version-from-id heuristic so models
 * without an explicit date still sort sensibly. Shared by the chat picker
 * (`ModelMenuPopover`) and the failure escape-hatch chips (`ErrorBubbleCard`)
 * so both rank a family identically -- the model at index 0 is the family's
 * flagship/top row in either surface.
 *
 *   compareModelsByRelease(opus48, opus47) -> negative (4.8 first)
 *   compareModelsByRelease(gpt55,  gpt54)  -> negative (5.5 first)
 *   compareModelsByRelease(opus47, haiku45)-> negative (4-7 > 4-5)
 */
export function compareModelsByRelease(
  a: { id: string; releasedAt?: string },
  b: { id: string; releasedAt?: string },
): number {
  if (a.releasedAt && b.releasedAt) {
    return b.releasedAt.localeCompare(a.releasedAt);
  }
  if (a.releasedAt && !b.releasedAt) return -1;
  if (!a.releasedAt && b.releasedAt) return 1;
  const diff = extractModelIdVersion(b.id) - extractModelIdVersion(a.id);
  if (diff !== 0) return diff;
  return 0; // stable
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
