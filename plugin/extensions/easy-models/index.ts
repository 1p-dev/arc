// Easy Models — plugin-owned curated catalogues.
//
// Registered as a proper provider plugin (its own openclaw.plugin.json
// declaring the three providers + their auth env vars) so openclaw's
// catalog-hook resolution actually loads and iterates this plugin's
// registrations. The agency-agent team-orchestration plugin tried to
// register these provider hooks itself but never had its
// augmentModelCatalog invoked because the catalog-hook discovery path
// only recognises plugins whose own manifest declares them as provider
// plugins.
//
// The curated lists below are the single source of truth for what shows
// in the picker. Adding a new model is a plugin-only edit here.

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";

import { OLLAMA_CATALOG, CLOUD_OLLAMA_PROVIDER } from "./ollama-catalog.js";

// ── Curated allowlists (FIRST entry is the flagship) ────────────────────

const CURATED_ANTHROPIC: readonly string[] = [
  "claude-opus-4-8",
  "claude-opus-4-7",
  "claude-sonnet-4-6",
  "claude-haiku-4-5-20251001",
] as const;

const CURATED_OPENAI: readonly string[] = [
  "gpt-5.5",
  "gpt-5.5-pro",
  "gpt-5.4",
  "gpt-5.4-pro",
  "gpt-5.4-mini",
  "gpt-5.4-nano",
  "gpt-5.3",
] as const;

const CURATED_CODEX: readonly string[] = [
  "gpt-5.5",
  "gpt-5.4",
  // gpt-5.3-codex withdrawn by OpenAI -- see plugin/src/removed-models.ts.
] as const;

// The current xAI frontier models per the live /v1/models API (everything else
// it returns -- grok-4, grok-4-fast, grok-3, grok-4.20-0309-* -- is an older
// alias/snapshot). grok-4.3 = general flagship, grok-build-0.1 = coding/build.
const CURATED_XAI: readonly string[] = ["grok-4.3", "grok-build-0.1"] as const;

// Curated Gemini set (provider `google` / `gemini`). Google's live /models API
// returns the full catalogue (older 1.5/2.x, preview snapshots, ...); we
// suppress everything outside this list. `google-vertex` is intentionally NOT
// curated here -- it's gated by the UI GCP toggle.
const CURATED_GOOGLE: readonly string[] = [
  "gemini-3.1-pro-preview",
  "gemini-3.1-pro-preview-customtools",
  "gemini-3.1-flash-lite-preview",
  // 3.1+ only -- gemini-3-flash-preview / gemini-3-pro-preview (3.0 gen) and
  // anything older are suppressed.
] as const;

const OPENAI_XHIGH: readonly string[] = [
  "gpt-5.5",
  "gpt-5.5-pro",
  "gpt-5.4",
  "gpt-5.4-pro",
  "gpt-5.4-mini",
  "gpt-5.4-nano",
] as const;

const OPENAI_MODERN: readonly string[] = [
  "gpt-5.5",
  "gpt-5.5-pro",
  "gpt-5.4",
  "gpt-5.4-pro",
  "gpt-5.4-mini",
  "gpt-5.4-nano",
  "gpt-5.3",
] as const;

const CODEX_XHIGH: readonly string[] = ["gpt-5.5", "gpt-5.4"] as const;
const CODEX_MODERN: readonly string[] = ["gpt-5.5", "gpt-5.4"] as const;

// ── Fallback metadata ───────────────────────────────────────────────────

interface ModelEntry {
  id: string;
  name: string;
  provider: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  input?: Array<"text" | "image" | "document">;
}

const ANTHROPIC_FALLBACK: Record<string, ModelEntry> = {
  "claude-opus-4-8": {
    id: "claude-opus-4-8",
    name: "Claude Opus 4.8",
    provider: "anthropic",
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    reasoning: true,
    input: ["text", "image", "document"],
  },
  "claude-opus-4-7": {
    id: "claude-opus-4-7",
    name: "Claude Opus 4.7",
    provider: "anthropic",
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    reasoning: true,
    input: ["text", "image", "document"],
  },
  "claude-sonnet-4-6": {
    id: "claude-sonnet-4-6",
    name: "Claude Sonnet 4.6",
    provider: "anthropic",
    contextWindow: 1_000_000,
    maxTokens: 64_000,
    reasoning: true,
    input: ["text", "image", "document"],
  },
  "claude-haiku-4-5-20251001": {
    id: "claude-haiku-4-5-20251001",
    name: "Claude Haiku 4.5",
    provider: "anthropic",
    contextWindow: 200_000,
    maxTokens: 64_000,
    reasoning: true,
    input: ["text", "image", "document"],
  },
};

const OPENAI_LARGE_CTX = 1_050_000;
const OPENAI_LARGE_MAX = 128_000;

const OPENAI_FALLBACK: Record<string, ModelEntry> = {
  "gpt-5.5": {
    id: "gpt-5.5",
    name: "gpt-5.5",
    provider: "openai",
    contextWindow: OPENAI_LARGE_CTX,
    maxTokens: OPENAI_LARGE_MAX,
    reasoning: true,
    input: ["text", "image"],
  },
  "gpt-5.5-pro": {
    id: "gpt-5.5-pro",
    name: "gpt-5.5-pro",
    provider: "openai",
    contextWindow: OPENAI_LARGE_CTX,
    maxTokens: OPENAI_LARGE_MAX,
    reasoning: true,
    input: ["text", "image"],
  },
  "gpt-5.4": {
    id: "gpt-5.4",
    name: "gpt-5.4",
    provider: "openai",
    contextWindow: OPENAI_LARGE_CTX,
    maxTokens: OPENAI_LARGE_MAX,
    reasoning: true,
    input: ["text", "image"],
  },
  "gpt-5.4-pro": {
    id: "gpt-5.4-pro",
    name: "gpt-5.4-pro",
    provider: "openai",
    contextWindow: OPENAI_LARGE_CTX,
    maxTokens: OPENAI_LARGE_MAX,
    reasoning: true,
    input: ["text", "image"],
  },
  "gpt-5.4-mini": {
    id: "gpt-5.4-mini",
    name: "gpt-5.4-mini",
    provider: "openai",
    reasoning: true,
    input: ["text", "image"],
  },
  "gpt-5.4-nano": {
    id: "gpt-5.4-nano",
    name: "gpt-5.4-nano",
    provider: "openai",
    reasoning: true,
    input: ["text", "image"],
  },
  "gpt-5.3": {
    id: "gpt-5.3",
    name: "gpt-5.3",
    provider: "openai",
    reasoning: true,
    input: ["text", "image"],
  },
};

const CODEX_MAX = 128_000;

// Codex (ChatGPT subscription) input window. The model card advertises a 400K
// total window for GPT-5.5 in Codex, but that is 272K input + 128K reserved
// output (openai/codex#19409, #19319). Our contextWindow is the INPUT window
// (maxTokens is the output budget), same as every other model here, so it is
// 272K -- the same as gpt-5.4 Codex. NOT the old flat 240K, and NOT the 400K
// total (which would let the fit guard overrun the real input cap). The
// authoritative dispatch value lives in inject-curated-models.ts; keep in sync.
const CODEX_CTX = 272_000;
const CODEX_FALLBACK: Record<string, ModelEntry> = {
  "gpt-5.5": {
    id: "gpt-5.5",
    name: "gpt-5.5",
    provider: "openai-codex",
    contextWindow: CODEX_CTX,
    maxTokens: CODEX_MAX,
    reasoning: true,
    input: ["text", "image"],
  },
  "gpt-5.4": {
    id: "gpt-5.4",
    name: "gpt-5.4",
    provider: "openai-codex",
    contextWindow: CODEX_CTX,
    maxTokens: CODEX_MAX,
    reasoning: true,
    input: ["text", "image"],
  },
};

const XAI_DEFAULT_CTX = 256_000;
// grok-4.3 context window per xAI docs (https://docs.x.ai/developers/models/grok-4.3):
// 1,000,000 tokens, always-on reasoning, no stated output-token limit. NOT the
// 256k default and NOT the 2M of grok-4-fast/grok-4.1-fast (4.3 aliases those
// ids for routing but has its own 1M window). The subscription gates
// access/usage, not the context window — we dispatch against api.x.ai with the
// api:access scope. grok-build-0.1 has no published window (its API entry shows
// a long-context tier above 200k), so it stays at the conservative default.
const XAI_GROK_4_3_CTX = 1_000_000;

const XAI_FALLBACK: Record<string, ModelEntry> = {
  // Real id + capabilities from xAI /v1/language-models: text+image in, text
  // out, long-context tier above 200k. Older grok-4*/grok-3* ids alias to this.
  "grok-4.3": {
    id: "grok-4.3",
    name: "Grok 4.3",
    provider: "xai",
    contextWindow: XAI_GROK_4_3_CTX,
    maxTokens: 64_000,
    reasoning: true,
    input: ["text", "image"],
  },
  "grok-build-0.1": {
    id: "grok-build-0.1",
    name: "Grok Build 0.1",
    provider: "xai",
    contextWindow: XAI_DEFAULT_CTX,
    maxTokens: 64_000,
    reasoning: true,
    input: ["text", "image"],
  },
};

// ── Anthropic API fetch (uses OAuth token from auth-profiles) ───────────

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

function resolveAuthProfilesPath(): string | null {
  const candidates = [
    nodePath.join(os.homedir(), ".openclaw", "agents", "default", "agent", "auth-profiles.json"),
    "/data/state/agents/default/agent/auth-profiles.json",
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      // ignore
    }
  }
  return null;
}

function readAnthropicOAuthToken(): string | null {
  const p = resolveAuthProfilesPath();
  if (!p) return null;
  try {
    const raw = fs.readFileSync(p, "utf8");
    const parsed = JSON.parse(raw) as {
      profiles?: Record<string, { type?: string; access?: string }>;
    };
    const prof = parsed.profiles?.["anthropic:default"];
    if (!prof || prof.type !== "oauth" || typeof prof.access !== "string") return null;
    return prof.access;
  } catch {
    return null;
  }
}

// ── Provider auth detection ─────────────────────────────────────────────
// The picker must only advertise models the operator can actually call. A
// row is not just useless without a credential — selecting it falls through
// to another provider's model and inherits ITS rate limit (e.g. a
// subscription-only box with no OpenAI API key would offer the direct-OpenAI
// "pro"/1M rows, and picking one silently routed to Anthropic and hit the
// Claude subscription cap). So each catalogue is gated on its provider's auth.
//
// Tri-state on purpose: a provider is suppressed only when we can POSITIVELY
// confirm it has no credential (auth-profiles.json readable + no matching
// profile secret + no env key). If the profile store can't be read at all we
// return "unknown" and callers fail OPEN — a transient read error must never
// blank the picker.

type AuthState = "present" | "absent" | "unknown";

function readAuthProfiles(): Record<
  string,
  { type?: string; access?: string; apiKey?: string }
> | null {
  const p = resolveAuthProfilesPath();
  if (!p) return null;
  try {
    const raw = fs.readFileSync(p, "utf8");
    const parsed = JSON.parse(raw) as {
      profiles?: Record<string, { type?: string; access?: string; apiKey?: string }>;
    };
    return parsed.profiles ?? {};
  } catch {
    return null;
  }
}

function providerAuthState(
  profileKey: string,
  envVars: readonly string[] = [],
): AuthState {
  for (const ev of envVars) {
    if ((process.env[ev] ?? "").trim().length > 0) return "present";
  }
  const profiles = readAuthProfiles();
  if (profiles == null) return "unknown";
  const secret = profiles[profileKey]?.access ?? profiles[profileKey]?.apiKey;
  return typeof secret === "string" && secret.trim().length > 0
    ? "present"
    : "absent";
}

// anthropicAuth gates getAnthropicCatalog (anthropic is the default model, so
// when its credential is absent we return an empty augment and lean on the
// config-injected default to stay dispatchable). openai/codex curation is
// auth-independent in the catalog (always dispatchable; picker gated UI-side),
// so they need no auth probe here. xAI is discovered-only (not config-injected)
// and still gates its suppression on the credential.
function anthropicAuth(): AuthState {
  return providerAuthState("anthropic:default", ["ANTHROPIC_API_KEY"]);
}
// xAI: OAuth subscription profile or XAI_API_KEY env.
function xaiAuth(): AuthState {
  return providerAuthState("xai:default", ["XAI_API_KEY"]);
}

interface CacheFile {
  fetchedAt: number;
  // Signature of the curated inputs this cache was built from. When the
  // CURATED_* list (or CACHE_SIG_VERSION) changes the signature no longer
  // matches and the cache is rebuilt — so editing the curated set takes effect
  // on the next deploy WITHOUT manually wiping `~/.openclaw/<p>-catalog.json`
  // on every host. Before this field existed the 6h TTL alone meant a curated
  // change could be masked by a same-day cache for up to 6 hours (live hit:
  // grok-4.3 not showing on mai, 2026-06-02). Optional so pre-signature caches
  // read back as a mismatch and rebuild.
  signature?: string;
  entries: ModelEntry[];
}

// Bump to force a global cache rebuild when the cache entry SHAPE changes
// structurally (not just the curated ids).
const CACHE_SIG_VERSION = "v2";

// Signature covers BOTH the curated id list AND the fallback metadata for those
// ids, so editing a model's contextWindow/maxTokens/etc. (not just adding or
// removing ids) also busts the cache. Static object literals stringify stably.
function curatedSignature(curated: readonly string[], fallback: Record<string, ModelEntry>): string {
  const ids = [...curated].sort();
  const meta = ids.map((id) => JSON.stringify(fallback[id] ?? null)).join("|");
  return `${CACHE_SIG_VERSION}:${ids.join(",")}:${meta}`;
}

/** Cache is usable only if it matches the current curated signature AND is within TTL. */
function cacheFresh(cached: CacheFile | null, signature: string): cached is CacheFile {
  return (
    !!cached && cached.signature === signature && Date.now() - cached.fetchedAt < CACHE_TTL_MS
  );
}

function cachePath(name: string): string {
  return nodePath.join(os.homedir(), ".openclaw", `${name}-catalog.json`);
}

/** Provider catalogue caches this extension owns on disk. */
const DISK_CACHE_NAMES = ["anthropic", "openai", "openai-codex", "xai"] as const;

/**
 * Delete the on-disk curated-catalogue caches so the next augment re-fetches
 * from the live provider API. Part of the unified model/provider cache flush:
 * the gateway clears its in-memory caches on SIGUSR2 (see
 * openclaw/src/agents/model-provider-cache.ts); this clears the plugin's own
 * disk layer on the same signal. Best-effort per file.
 */
function clearEasyModelsDiskCache(): string[] {
  const cleared: string[] = [];
  for (const name of DISK_CACHE_NAMES) {
    try {
      const p = cachePath(name);
      if (fs.existsSync(p)) {
        fs.rmSync(p);
        cleared.push(`${name}-catalog`);
      }
    } catch {
      // best effort
    }
  }
  return cleared;
}

function loadCache(name: string): CacheFile | null {
  try {
    const raw = fs.readFileSync(cachePath(name), "utf8");
    const parsed = JSON.parse(raw) as CacheFile;
    if (typeof parsed.fetchedAt !== "number" || !Array.isArray(parsed.entries)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function saveCache(name: string, entries: ModelEntry[], signature: string): void {
  try {
    fs.mkdirSync(nodePath.dirname(cachePath(name)), { recursive: true });
    const payload: CacheFile = { fetchedAt: Date.now(), signature, entries };
    fs.writeFileSync(cachePath(name), JSON.stringify(payload, null, 2));
  } catch {
    // best effort
  }
}

interface AnthropicApiModel {
  id: string;
  display_name?: string;
  max_input_tokens?: number;
  capabilities?: {
    image_input?: { supported?: boolean };
    pdf_input?: { supported?: boolean };
    thinking?: { supported?: boolean };
  };
}

async function fetchAnthropicModels(token: string, signal?: AbortSignal): Promise<AnthropicApiModel[]> {
  const res = await fetch("https://api.anthropic.com/v1/models", {
    headers: {
      Authorization: `Bearer ${token}`,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "oauth-2025-04-20",
    },
    signal,
  });
  if (!res.ok) throw new Error(`Anthropic /v1/models returned ${res.status}`);
  const body = (await res.json()) as { data?: AnthropicApiModel[] };
  return body.data ?? [];
}

let anthropicInFlight: Promise<ModelEntry[]> | null = null;

async function getAnthropicCatalog(): Promise<ModelEntry[]> {
  if (anthropicAuth() === "absent") return [];
  if (anthropicInFlight) return anthropicInFlight;
  anthropicInFlight = (async () => {
    try {
      const sig = curatedSignature(CURATED_ANTHROPIC, ANTHROPIC_FALLBACK);
      const cached = loadCache("anthropic");
      // Inline (not the cacheFresh guard) so `cached` keeps its CacheFile|null
      // type for the no-token fallback below.
      if (cached && cached.signature === sig && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
        return cached.entries;
      }
      const token = readAnthropicOAuthToken();
      if (!token) {
        return cached?.entries ?? CURATED_ANTHROPIC.map((id) => ANTHROPIC_FALLBACK[id]).filter(Boolean);
      }
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 5000);
      try {
        const api = await fetchAnthropicModels(token, ctrl.signal);
        const curated: ModelEntry[] = [];
        const seen = new Set<string>();
        for (const m of api) {
          if (!CURATED_ANTHROPIC.includes(m.id)) continue;
          const caps = m.capabilities ?? {};
          const input: Array<"text" | "image" | "document"> = ["text"];
          if (caps.image_input?.supported) input.push("image");
          if (caps.pdf_input?.supported) input.push("document");
          curated.push({
            id: m.id,
            name: m.display_name ?? m.id,
            provider: "anthropic",
            contextWindow: m.max_input_tokens,
            reasoning: caps.thinking?.supported,
            input,
          });
          seen.add(m.id);
        }
        for (const id of CURATED_ANTHROPIC) {
          if (!seen.has(id) && ANTHROPIC_FALLBACK[id]) curated.push(ANTHROPIC_FALLBACK[id]);
        }
        saveCache("anthropic", curated, sig);
        return curated;
      } finally {
        clearTimeout(t);
      }
    } catch {
      const cached = loadCache("anthropic");
      return cached?.entries ?? CURATED_ANTHROPIC.map((id) => ANTHROPIC_FALLBACK[id]).filter(Boolean);
    } finally {
      anthropicInFlight = null;
    }
  })();
  return anthropicInFlight;
}

// Curated models stay DISPATCHABLE regardless of auth state. A missing or
// failing credential must surface as a recoverable auth error on the call
// ("connect / sign in"), never as an unresolvable-model error (model_not_found)
// before it. Gating the catalog on auth caused exactly that: while a provider's
// profile was absent/in-flux (a re-auth's remove→re-add window, or never signed
// in), the configured model "openai-codex/gpt-5.5" resolved to "Unknown model"
// instead of the truthful "not connected" auth error. Picker visibility is
// gated SEPARATELY, UI-side, on a real credential (useConnectedModels skips
// keyless curated ids), so advertising these in the catalog never leaks them
// into the picker. NOTE the asymmetry: getAnthropicCatalog still early-returns
// [] when its auth is absent -- left as-is because anthropic is the DEFAULT and
// inject-curated-models writes models.providers.anthropic unconditionally, so
// the default stays dispatchable regardless and never hit this gotcha.
// See engram 2026-06-01-curated-injection-unconditional-and-error-escape-hatch.
async function getOpenAICatalog(): Promise<ModelEntry[]> {
  const sig = curatedSignature(CURATED_OPENAI, OPENAI_FALLBACK);
  const cached = loadCache("openai");
  if (cacheFresh(cached, sig)) return cached.entries;
  const entries = CURATED_OPENAI.map((id) => OPENAI_FALLBACK[id]).filter(Boolean);
  saveCache("openai", entries, sig);
  return entries;
}

async function getCodexCatalog(): Promise<ModelEntry[]> {
  // Dispatchable regardless of auth (see getOpenAICatalog) — keeps a revoked /
  // removed / mid-reauth codex token surfacing as an auth error, not a
  // misleading model_not_found. Picker gates UI-side.
  const sig = curatedSignature(CURATED_CODEX, CODEX_FALLBACK);
  const cached = loadCache("openai-codex");
  if (cacheFresh(cached, sig)) return cached.entries;
  const entries = CURATED_CODEX.map((id) => CODEX_FALLBACK[id]).filter(Boolean);
  saveCache("openai-codex", entries, sig);
  return entries;
}

async function getXaiCatalog(): Promise<ModelEntry[]> {
  // Dispatchable regardless of auth (see getOpenAICatalog). Picker gates UI-side.
  const sig = curatedSignature(CURATED_XAI, XAI_FALLBACK);
  const cached = loadCache("xai");
  if (cacheFresh(cached, sig)) return cached.entries;
  const entries = CURATED_XAI.map((id) => XAI_FALLBACK[id]).filter(Boolean);
  saveCache("xai", entries, sig);
  return entries;
}

// ── Matching helpers ─────────────────────────────────────────────────────

function matchesPrefix(modelId: string, ids: readonly string[]): boolean {
  const trimmed = modelId.trim();
  return ids.some((id) => trimmed === id || trimmed.startsWith(`${id}-`));
}

// ── Cloud Ollama curation ────────────────────────────────────────────────

// True when the operator has actually added Cloud Ollama. We suppress every raw
// cloud-ollama config entry, so we must only re-supply the curated set when the
// provider is configured; otherwise augment adds nothing (nothing to show).
function cloudOllamaConfigured(ctx: {
  config?: { models?: { providers?: Record<string, unknown> } };
}): boolean {
  return Boolean(ctx.config?.models?.providers?.[CLOUD_OLLAMA_PROVIDER]);
}

// The corrected + pruned cloud-ollama catalogue, built from OLLAMA_CATALOG. The
// raw config entries (flat 200k, openclaw#70303) are suppressed; these replace
// them with real context windows. Name is the raw id — the picker's
// displayModelName prettifies ollama ids from the id anyway.
// Lowercased curated ids, for the suppress hook. The hook receives modelId
// already lower-cased (model-suppression.ts), and every OLLAMA_CATALOG key is
// lower-case, but normalise both sides so a future mixed-case key can't slip a
// curated model into the suppressed (non-dispatchable) set.
const CLOUD_OLLAMA_CURATED_IDS = new Set(
  Object.keys(OLLAMA_CATALOG).map((id) => id.toLowerCase()),
);

function buildCloudOllamaCatalog(): ModelEntry[] {
  return Object.entries(OLLAMA_CATALOG).map(([id, meta]) => ({
    id,
    name: id,
    provider: CLOUD_OLLAMA_PROVIDER,
    contextWindow: meta.contextWindow,
    maxTokens: meta.maxTokens,
    reasoning: meta.reasoning,
    input: meta.input,
  }));
}

// ── Plugin entry ─────────────────────────────────────────────────────────

export default definePluginEntry({
  id: "easy-models",
  name: "Easy Models (curated)",
  description: "Plugin-owned curated model catalogues for Anthropic, OpenAI, and OpenAI Codex",
  register(api) {
    process.stderr.write("EASY_MODELS_REGISTER_INVOKED\n");
    const regFn = (api as any).registerProvider;
    const fnSrc = regFn ? regFn.toString().slice(0, 80) : "<undefined>";
    process.stderr.write(`EASY_MODELS_REG_FN: ${fnSrc}\n`);
    api.logger.info(`[easy-models] register fn source: ${fnSrc}`);
    api.logger.info("[easy-models] registering anthropic+openai+openai-codex+xai provider hooks");

    // Anthropic
    (api as any).registerProvider({
      id: "easy-curated-anthropic",
      label: "Anthropic (curated)",
      augmentModelCatalog: async () => { process.stderr.write("AUGMENT_HOOK_FIRED\n");
        api.logger.info("[easy-models] anthropic augmentModelCatalog called");
        try {
          const out = await getAnthropicCatalog();
          api.logger.info(`[easy-models] anthropic returning ${out.length} curated entries`);
          return out;
        } catch (err) {
          api.logger.warn(`[easy-models] anthropic augment failed: ${String(err)}`);
          return [];
        }
      },
      suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
        if (ctx.provider !== "anthropic") return undefined;
        // Curation is auth-INDEPENDENT: keep curated ids in the catalog
        // unconditionally. The fork now runs config opt-in models (the curated
        // set is injected into models.providers.anthropic) through this hook too
        // (see model-catalog.ts mergeConfiguredOptInProviderModels), so an
        // auth-gated "suppress the whole family" here would remove the injected
        // default and surface "Unknown model" instead of a recoverable auth
        // error. Picker VISIBILITY when auth is absent is handled UI-side by
        // useConnectedModels (it skips keyless curated providers).
        const id = ctx.modelId.trim();
        if (CURATED_ANTHROPIC.includes(id)) return undefined;
        return { suppress: true };
      },
    });

    // OpenAI direct
    (api as any).registerProvider({
      id: "easy-curated-openai",
      label: "OpenAI (curated)",
      augmentModelCatalog: async () => { process.stderr.write("AUGMENT_HOOK_FIRED\n");
        api.logger.info("[easy-models] openai augmentModelCatalog called");
        try {
          const out = await getOpenAICatalog();
          api.logger.info(`[easy-models] openai returning ${out.length} curated entries`);
          return out;
        } catch (err) {
          api.logger.warn(`[easy-models] openai augment failed: ${String(err)}`);
          return [];
        }
      },
      suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
        if (ctx.provider !== "openai") return undefined;
        // Auth-INDEPENDENT curation; see the anthropic hook above. The curated
        // set is config-injected and now passes through this hook, so curated
        // ids must stay in the catalog regardless of credential. Picker
        // visibility is gated UI-side (useConnectedModels).
        const id = ctx.modelId.trim();
        if (CURATED_OPENAI.includes(id)) return undefined;
        return { suppress: true };
      },
      supportsXHighThinking: (ctx: { modelId: string }) => matchesPrefix(ctx.modelId, OPENAI_XHIGH),
      isModernModelRef: (ctx: { modelId: string }) => matchesPrefix(ctx.modelId, OPENAI_MODERN),
    });

    // OpenAI Codex (ChatGPT OAuth)
    (api as any).registerProvider({
      id: "easy-curated-openai-codex",
      label: "OpenAI Codex (curated)",
      augmentModelCatalog: async () => { process.stderr.write("AUGMENT_HOOK_FIRED\n");
        api.logger.info("[easy-models] openai-codex augmentModelCatalog called");
        try {
          const out = await getCodexCatalog();
          api.logger.info(`[easy-models] openai-codex returning ${out.length} curated entries`);
          return out;
        } catch (err) {
          api.logger.warn(`[easy-models] openai-codex augment failed: ${String(err)}`);
          return [];
        }
      },
      suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
        if (ctx.provider !== "openai-codex") return undefined;
        // Auth-INDEPENDENT curation; see the anthropic hook above. Keeps a dead
        // or mid-reauth Codex token surfacing as a recoverable auth error rather
        // than model_not_found. Picker visibility is gated UI-side.
        const id = ctx.modelId.trim();
        if (CURATED_CODEX.includes(id)) return undefined;
        return { suppress: true };
      },
      supportsXHighThinking: (ctx: { modelId: string }) => matchesPrefix(ctx.modelId, CODEX_XHIGH),
      isModernModelRef: (ctx: { modelId: string }) => matchesPrefix(ctx.modelId, CODEX_MODERN),
    });

    // xAI (Grok) — curated like the others. The fork's bundled xai provider
    // exposes the full Grok catalogue; we suppress everything outside
    // CURATED_XAI so the picker only shows the curated set. Gated on the xAI
    // credential (OAuth subscription profile or XAI_API_KEY) so a box without
    // xAI auth never advertises Grok rows.
    (api as any).registerProvider({
      id: "easy-curated-xai",
      label: "xAI (curated)",
      augmentModelCatalog: async () => {
        api.logger.info("[easy-models] xai augmentModelCatalog called");
        try {
          const out = await getXaiCatalog();
          api.logger.info(`[easy-models] xai returning ${out.length} curated entries`);
          return out;
        } catch (err) {
          api.logger.warn(`[easy-models] xai augment failed: ${String(err)}`);
          return [];
        }
      },
      suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
        if (ctx.provider !== "xai") return undefined;
        if (xaiAuth() === "absent") return { suppress: true };
        const id = ctx.modelId.trim();
        if (CURATED_XAI.includes(id)) return undefined;
        return { suppress: true };
      },
    });

    // Google (Gemini) — curated like the others. Unlike the subscription
    // providers, Google discovers its models live (/models), so suppression
    // alone curates it: we drop everything outside CURATED_GOOGLE. No augment
    // hook needed. google-vertex is left untouched (it shows only if Vertex is
    // actually connected; it is a separate SA-auth provider, not curated here).
    (api as any).registerProvider({
      id: "easy-curated-google",
      label: "Google (curated)",
      suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
        if (ctx.provider !== "google" && ctx.provider !== "gemini") return undefined;
        const id = ctx.modelId.trim();
        if (CURATED_GOOGLE.includes(id)) return undefined;
        return { suppress: true };
      },
    });

    // Cloud Ollama — curated by the same hooks, but it is a CONFIG opt-in
    // provider: the fork writes models.providers.cloud-ollama.models[] with a
    // flat 200k context for every model (openclaw#70303). The fork now runs
    // config opt-in models through suppressBuiltInModel too (see model-catalog.ts
    // mergeConfiguredOptInProviderModels), so we suppress EVERY raw cloud-ollama
    // entry and re-supply the corrected, pruned keep-set via augmentModelCatalog.
    // Off-map ids (context < 200k, > 1yr old, unknown) never come back; kept ids
    // get their real context window. Replaces the old boot-time
    // ollama-catalog-reconcile (which only ran once and got clobbered by the next
    // discovery rewrite). Self-healing on every catalogue rebuild.
    (api as any).registerProvider({
      id: "easy-curated-cloud-ollama",
      label: "Cloud Ollama (curated)",
      augmentModelCatalog: async (ctx: {
        config?: { models?: { providers?: Record<string, unknown> } };
      }) => {
        if (!cloudOllamaConfigured(ctx)) return [];
        const out = buildCloudOllamaCatalog();
        api.logger.info(`[easy-models] cloud-ollama augment returning ${out.length} curated entries`);
        return out;
      },
      suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
        if (ctx.provider !== CLOUD_OLLAMA_PROVIDER) return undefined;
        // Curation is auth/display logic, but suppressBuiltInModel ALSO gates
        // dispatch (model.ts resolveModelAsync returns "Unknown model" for a
        // suppressed id). Suppressing the WHOLE family therefore made every
        // curated cloud-ollama model undispatchable -- the provider test failed
        // with "FailoverError: Unknown model: cloud-ollama/deepseek-v4-flash"
        // while every other provider tested fine. Match the anthropic/openai/
        // openai-codex/xai hooks: KEEP curated ids (they must stay dispatchable
        // AND keep their corrected catalogue entry), suppress only the
        // non-curated raw entries (old/weak/superseded models pruned from
        // OLLAMA_CATALOG) so they stay hidden and unselectable.
        const id = ctx.modelId.trim().toLowerCase();
        if (CLOUD_OLLAMA_CURATED_IDS.has(id)) return undefined;
        return { suppress: true };
      },
    });

    api.logger.info("[easy-models] all 6 provider hooks registered");

    // Unified cache flush: the gateway clears its in-memory model/provider
    // caches on SIGUSR2; we clear our on-disk curated-catalogue cache on the
    // same signal so a flush re-fetches from the live provider API. Guarded so
    // repeated register() calls (multiple module scopes) add only one listener.
    if (!(globalThis as any).__easyModelsFlushListener) {
      (globalThis as any).__easyModelsFlushListener = true;
      process.on("SIGUSR2", () => {
        const cleared = clearEasyModelsDiskCache();
        api.logger.info(
          `[easy-models] SIGUSR2: disk catalogue cache cleared (${cleared.join(", ") || "nothing cached"})`,
        );
      });
    }
  },
});
