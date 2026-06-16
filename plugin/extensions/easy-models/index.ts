// Easy Models — plugin-owned curated catalogue PRUNING (suppress hooks).
//
// Registered as a proper provider plugin (its own openclaw.plugin.json
// declaring the providers + their auth env vars) so openclaw's catalog-hook
// resolution actually loads and iterates this plugin's registrations.
//
// ── THE ONE PATH (display == dispatch) ──────────────────────────────────────
// Curated model DISPLAY now comes from the gateway's single source of truth:
// the per-run ModelRegistry (pi-model-discovery.discoverModels) registers the
// CURATED providers from curated-models.ts, and loadModelCatalog overlays their
// curated display metadata (tagline / capability grades / release date / token
// tier) onto those rows. That is the SAME registry + catalogue dispatch uses.
//
// So this plugin no longer AUGMENTS the catalogue (the old augmentModelCatalog
// hooks + their live fetch / disk cache / fallback maps were deleted — the
// gateway overlay replaced them; deleting them removed a whole duplicate
// display path). It only SUPPRESSES: prune the registry's built-in models down
// to the curated set for providers whose bundled catalogue is broader than ours
// (xai's full Grok list, Google's live /models, the zai onboard preset's
// glm-*-flash/-v rows, any stale pi built-ins). Do NOT reintroduce an augment
// hook here — curated display data has ONE home: curated-models.ts.

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { CURATED, CURATED_GOOGLE_IDS } from "openclaw/plugin-sdk/curated-models";

// ── Curated allowlists (derived from curated-models.ts; FIRST entry = flagship) ──
// The single source of truth is the gateway catalogue (curated-models.ts, via
// the plugin-SDK subpath). These are just its id lists, used to decide which
// built-in models to KEEP (everything else for that provider is suppressed).
const CURATED_ANTHROPIC: readonly string[] = CURATED.anthropic.map((m) => m.id);
const CURATED_OPENAI: readonly string[] = CURATED.openai.map((m) => m.id);
const CURATED_CODEX: readonly string[] = CURATED.codex.map((m) => m.id);
const CURATED_XAI: readonly string[] = CURATED.xai.map((m) => m.id);
const CURATED_GOOGLE: readonly string[] = CURATED_GOOGLE_IDS;
const CURATED_CLOUD_OLLAMA: readonly string[] = CURATED.cloudOllama.map((m) => m.id);
const CURATED_ZAI: readonly string[] = CURATED.zai.map((m) => m.id);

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

// ── Provider auth detection ─────────────────────────────────────────────────
// xai/zai suppression is GATED on the provider credential: a box without that
// provider's auth must not advertise its (bundled / onboard-preset) rows.
//
// Tri-state on purpose: a provider is suppressed only when we can POSITIVELY
// confirm it has no credential (auth-profiles.json readable + no matching
// profile secret + no env key). If the profile store can't be read at all we
// return "unknown" and callers fail OPEN — a transient read error must never
// blank the picker.

type AuthState = "present" | "absent" | "unknown";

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

function readAuthProfiles(): Record<
  string,
  { type?: string; access?: string; apiKey?: string; key?: string }
> | null {
  const p = resolveAuthProfilesPath();
  if (!p) return null;
  try {
    const raw = fs.readFileSync(p, "utf8");
    const parsed = JSON.parse(raw) as {
      profiles?: Record<string, { type?: string; access?: string; apiKey?: string; key?: string }>;
    };
    return parsed.profiles ?? {};
  } catch {
    return null;
  }
}

function providerAuthState(profileKey: string, envVars: readonly string[] = []): AuthState {
  for (const ev of envVars) {
    if ((process.env[ev] ?? "").trim().length > 0) return "present";
  }
  const profiles = readAuthProfiles();
  if (profiles == null) return "unknown";
  const prof = profiles[profileKey];
  const secret = prof?.access ?? prof?.apiKey ?? prof?.key;
  return typeof secret === "string" && secret.trim().length > 0 ? "present" : "absent";
}

// xAI: OAuth subscription profile or XAI_API_KEY env.
function xaiAuth(): AuthState {
  return providerAuthState("xai:default", ["XAI_API_KEY"]);
}
// Z.AI: api-key profile (the bundled zai extension writes zai:default; the
// "z-ai" alias is also accepted) or ZAI_API_KEY / Z_AI_API_KEY env.
function zaiAuth(): AuthState {
  const direct = providerAuthState("zai:default", ["ZAI_API_KEY", "Z_AI_API_KEY"]);
  if (direct !== "absent") return direct;
  return providerAuthState("z-ai:default", []);
}

// ── Matching helpers ─────────────────────────────────────────────────────────

function matchesPrefix(modelId: string, ids: readonly string[]): boolean {
  const trimmed = modelId.trim();
  return ids.some((id) => trimmed === id || trimmed.startsWith(`${id}-`));
}

// ── Plugin entry ──────────────────────────────────────────────────────────────

export default definePluginEntry({
  id: "easy-models",
  name: "Easy Models (curated)",
  description: "Prunes provider catalogues to the gateway's curated model set",
  register(api) {
    api.logger.info("[easy-models] registering curated suppression hooks");

    // Anthropic — keep only the curated ids. Auth-INDEPENDENT: the curated set
    // is registered/dispatchable regardless of credential so a missing or
    // mid-reauth Anthropic key surfaces as a recoverable auth error on the call,
    // never as a misleading model_not_found. Picker VISIBILITY when auth is
    // absent is gated separately, UI-side (useConnectedModels skips keyless
    // curated providers). Same reasoning for openai/codex below.
    (api as any).registerProvider({
      id: "easy-curated-anthropic",
      label: "Anthropic (curated)",
      suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
        if (ctx.provider !== "anthropic") return undefined;
        if (CURATED_ANTHROPIC.includes(ctx.modelId.trim())) return undefined;
        return { suppress: true };
      },
    });

    // OpenAI direct
    (api as any).registerProvider({
      id: "easy-curated-openai",
      label: "OpenAI (curated)",
      suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
        if (ctx.provider !== "openai") return undefined;
        if (CURATED_OPENAI.includes(ctx.modelId.trim())) return undefined;
        return { suppress: true };
      },
      supportsXHighThinking: (ctx: { modelId: string }) => matchesPrefix(ctx.modelId, OPENAI_XHIGH),
      isModernModelRef: (ctx: { modelId: string }) => matchesPrefix(ctx.modelId, OPENAI_MODERN),
    });

    // OpenAI Codex (ChatGPT OAuth)
    (api as any).registerProvider({
      id: "easy-curated-openai-codex",
      label: "OpenAI Codex (curated)",
      suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
        if (ctx.provider !== "openai-codex") return undefined;
        if (CURATED_CODEX.includes(ctx.modelId.trim())) return undefined;
        return { suppress: true };
      },
      supportsXHighThinking: (ctx: { modelId: string }) => matchesPrefix(ctx.modelId, CODEX_XHIGH),
      isModernModelRef: (ctx: { modelId: string }) => matchesPrefix(ctx.modelId, CODEX_MODERN),
    });

    // xAI (Grok) — the bundled xai provider exposes the full Grok catalogue;
    // suppress everything outside CURATED_XAI so the picker shows only the
    // curated set. Gated on the xAI credential (OAuth subscription profile or
    // XAI_API_KEY) so a box without xAI auth never advertises Grok rows.
    (api as any).registerProvider({
      id: "easy-curated-xai",
      label: "xAI (curated)",
      suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
        if (ctx.provider !== "xai") return undefined;
        if (xaiAuth() === "absent") return { suppress: true };
        if (CURATED_XAI.includes(ctx.modelId.trim())) return undefined;
        return { suppress: true };
      },
    });

    // Google (Gemini) — Google discovers its models live (/models); suppress
    // everything outside CURATED_GOOGLE. google-vertex is left untouched
    // (separate SA-auth provider, not curated here).
    (api as any).registerProvider({
      id: "easy-curated-google",
      label: "Google (curated)",
      suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
        if (ctx.provider !== "google" && ctx.provider !== "gemini") return undefined;
        if (CURATED_GOOGLE.includes(ctx.modelId.trim())) return undefined;
        return { suppress: true };
      },
    });

    // Cloud Ollama — curated STATIC subset; suppress any non-curated id should
    // the gateway ever discover cloud-ollama models live or merge a broader
    // onboard preset.
    (api as any).registerProvider({
      id: "easy-curated-cloud-ollama",
      label: "Cloud Ollama (curated)",
      suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
        if (ctx.provider !== "cloud-ollama") return undefined;
        if (CURATED_CLOUD_OLLAMA.includes(ctx.modelId.trim())) return undefined;
        return { suppress: true };
      },
    });

    // Z.AI (GLM) — curated like xai. The bundled zai provider extension owns
    // dispatch (endpoint selection, auth, tool-stream) and the gateway's per-run
    // registry registers the CURATED.zai rows (gated on a zai credential, see
    // register-curated-providers.ts). The onboard preset writes the full GLM
    // catalogue (glm-*-flash / -v) into config; suppression drops everything
    // outside CURATED_ZAI so the BUILT-IN zai shows exactly the curated list.
    // Gated on the zai credential so a box without zai auth never advertises GLM.
    // NOTE: a regular OpenAI-compatible custom provider pointed at a z.ai base
    // URL has a DIFFERENT provider id, so this hook never prunes it — it shows
    // all of its discovered /models, by design.
    (api as any).registerProvider({
      id: "easy-curated-zai",
      label: "Z.AI (curated)",
      suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
        if (ctx.provider !== "zai" && ctx.provider !== "z-ai") return undefined;
        if (zaiAuth() === "absent") return { suppress: true };
        if (CURATED_ZAI.includes(ctx.modelId.trim())) return undefined;
        return { suppress: true };
      },
    });

    api.logger.info("[easy-models] all 7 curated suppression hooks registered");
  },
});
