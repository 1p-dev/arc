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
  "gpt-5.3-codex",
] as const;

const CURATED_XAI: readonly string[] = [
  "grok-4",
  "grok-4-fast",
  "grok-4-1-fast",
  "grok-code-fast-1",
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

const CODEX_XHIGH: readonly string[] = ["gpt-5.5", "gpt-5.4", "gpt-5.3-codex"] as const;
const CODEX_MODERN: readonly string[] = ["gpt-5.5", "gpt-5.4", "gpt-5.3-codex"] as const;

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

const CODEX_CTX = 240_000;
const CODEX_MAX = 128_000;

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
  "gpt-5.3-codex": {
    id: "gpt-5.3-codex",
    name: "gpt-5.3-codex",
    provider: "openai-codex",
    contextWindow: CODEX_CTX,
    maxTokens: CODEX_MAX,
    reasoning: true,
    input: ["text"],
  },
};

const XAI_DEFAULT_CTX = 256_000;
const XAI_LARGE_CTX = 2_000_000;

const XAI_FALLBACK: Record<string, ModelEntry> = {
  "grok-4": {
    id: "grok-4",
    name: "Grok 4",
    provider: "xai",
    contextWindow: XAI_DEFAULT_CTX,
    maxTokens: 64_000,
    reasoning: true,
    input: ["text"],
  },
  "grok-4-fast": {
    id: "grok-4-fast",
    name: "Grok 4 Fast",
    provider: "xai",
    contextWindow: XAI_LARGE_CTX,
    maxTokens: 30_000,
    reasoning: true,
    input: ["text", "image"],
  },
  "grok-4-1-fast": {
    id: "grok-4-1-fast",
    name: "Grok 4.1 Fast",
    provider: "xai",
    contextWindow: XAI_LARGE_CTX,
    maxTokens: 30_000,
    reasoning: true,
    input: ["text", "image"],
  },
  "grok-code-fast-1": {
    id: "grok-code-fast-1",
    name: "Grok Code Fast 1",
    provider: "xai",
    contextWindow: XAI_DEFAULT_CTX,
    maxTokens: 10_000,
    reasoning: true,
    input: ["text"],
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

// Codex is OAuth-subscription only (no API-key env path); the profile is the
// sole credential source. OpenAI-direct and Anthropic can also come via env.
function anthropicAuth(): AuthState {
  return providerAuthState("anthropic:default", ["ANTHROPIC_API_KEY"]);
}
function openaiAuth(): AuthState {
  return providerAuthState("openai:default", ["OPENAI_API_KEY"]);
}
function codexAuth(): AuthState {
  return providerAuthState("openai-codex:default");
}
// xAI: OAuth subscription profile or XAI_API_KEY env.
function xaiAuth(): AuthState {
  return providerAuthState("xai:default", ["XAI_API_KEY"]);
}

interface CacheFile {
  fetchedAt: number;
  entries: ModelEntry[];
}

function cachePath(name: string): string {
  return nodePath.join(os.homedir(), ".openclaw", `${name}-catalog.json`);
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

function saveCache(name: string, entries: ModelEntry[]): void {
  try {
    fs.mkdirSync(nodePath.dirname(cachePath(name)), { recursive: true });
    const payload: CacheFile = { fetchedAt: Date.now(), entries };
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
      const cached = loadCache("anthropic");
      if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return cached.entries;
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
        saveCache("anthropic", curated);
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

async function getOpenAICatalog(): Promise<ModelEntry[]> {
  if (openaiAuth() === "absent") return [];
  const cached = loadCache("openai");
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return cached.entries;
  const entries = CURATED_OPENAI.map((id) => OPENAI_FALLBACK[id]).filter(Boolean);
  saveCache("openai", entries);
  return entries;
}

async function getCodexCatalog(): Promise<ModelEntry[]> {
  if (codexAuth() === "absent") return [];
  const cached = loadCache("openai-codex");
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return cached.entries;
  const entries = CURATED_CODEX.map((id) => CODEX_FALLBACK[id]).filter(Boolean);
  saveCache("openai-codex", entries);
  return entries;
}

async function getXaiCatalog(): Promise<ModelEntry[]> {
  if (xaiAuth() === "absent") return [];
  const cached = loadCache("xai");
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return cached.entries;
  const entries = CURATED_XAI.map((id) => XAI_FALLBACK[id]).filter(Boolean);
  saveCache("xai", entries);
  return entries;
}

// ── Matching helpers ─────────────────────────────────────────────────────

function matchesPrefix(modelId: string, ids: readonly string[]): boolean {
  const trimmed = modelId.trim();
  return ids.some((id) => trimmed === id || trimmed.startsWith(`${id}-`));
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
        // No Anthropic credential → hide the whole family (augment also []).
        if (anthropicAuth() === "absent") return { suppress: true };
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
        // No OpenAI API key on this box → hide the entire direct-OpenAI
        // family (the "pro"/1M rows) from the picker; augment also returns [].
        if (openaiAuth() === "absent") return { suppress: true };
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
        // No Codex OAuth subscription → hide the whole family (augment also []).
        if (codexAuth() === "absent") return { suppress: true };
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

    api.logger.info("[easy-models] all 4 provider hooks registered");
  },
});
