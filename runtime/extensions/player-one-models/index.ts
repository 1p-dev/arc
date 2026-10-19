// Player One Models — plugin-owned curated catalogue PRUNING (suppress hooks).
//
// Registered as a proper provider plugin (its own 1p.plugin.json
// declaring the providers + their auth env vars) so Player One's catalog-hook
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

import { normalizeProviderIdForAuth } from "player-one/plugin-sdk/agent-runtime";
import {
  curatedRowsForProvider,
  curatedSuccessor,
  isCuratedProvider,
  isCurrentRowOrDatedSnapshot,
  recommendedModelForProvider,
} from "player-one/plugin-sdk/curated-models";
import { definePluginEntry } from "player-one/plugin-sdk/plugin-entry";
import { getProviderEnvVars } from "player-one/plugin-sdk/provider-env-vars";
import { bedrockGlobalProfileIdFor, isBedrockGlobalProfileId } from "player-one/plugin-sdk/provider-models";
import { providerAuthState, type AuthState } from "./auth-state.js";

// ── Curated allowlists (read from curated-models.ts on every call) ──────────
// The single source of truth is the gateway catalogue (curated-models.ts, via
// the plugin-SDK subpath). Each hook asks it which ids a provider keeps
// (everything else for that provider is suppressed) at the moment it runs,
// never from a list captured at import: a hosted catalogue can add or retire
// rows while the gateway runs, and the hooks must see the catalogue in hand.
//
// A kept id is any name the catalogue gives a current row: its id, an other
// id, or a dated snapshot of either, compared without case. That is the rule
// the boot routing check keeps a pin by, so a pin the check leaves alone is
// never suppressed at dispatch. The suppression resolver lowercases the id
// before any hook sees it, so an exact comparison refused every capitalised
// row id, every other id and every dated snapshot. A sibling tier (`<row>-mini`)
// is not a snapshot and stays suppressed.
function isCuratedId(provider: string, modelId: string): boolean {
  return isCurrentRowOrDatedSnapshot(provider, modelId);
}

/**
 * Why an Amazon Bedrock id the catalogue does not carry is refused, naming the
 * row to choose: the Global row for the same model (or its successor) where
 * there is one, else the provider's recommended row.
 */
function amazonBedrockRefusal(modelId: string): string {
  const id = modelId.trim();
  const global = bedrockGlobalProfileIdFor(id);
  const sameModel = global
    ? isCuratedId("amazon-bedrock", global)
      ? global
      : curatedSuccessor("amazon-bedrock", global)
    : undefined;
  const choice = sameModel ?? recommendedModelForProvider("amazon-bedrock");
  const choose = choice ? ` Choose amazon-bedrock/${choice} instead` : " Choose an Amazon Bedrock model from the list";
  if (!isBedrockGlobalProfileId(id)) {
    return (
      `amazon-bedrock/${id} is a regional Bedrock model, and Player One serves Amazon Bedrock only through the ` +
      "inference profiles and models its catalogue lists, mostly the Global inference profile, which can route a " +
      `request to any AWS region.${choose} if that is acceptable; this choice is never moved there for you.`
    );
  }
  return `amazon-bedrock/${id} is not a model Player One serves on Amazon Bedrock.${choose}.`;
}

// The providers that have a hook of their own below. Every other curated
// provider takes the generic hook at the end of register().
const PROVIDERS_WITH_OWN_HOOK: ReadonlySet<string> = new Set([
  "anthropic",
  "anthropic-vertex",
  "amazon-bedrock",
  "bedrock",
  "aws-bedrock",
  "openai",
  "openai-codex",
  "xai",
  "google",
  "gemini",
  "cloud-ollama",
  "zai",
  "z-ai",
  "moonshot",
  "kimi",
  "kimi-code",
  "kimi-coding",
]);

// The env vars that carry a key for a provider taking the generic hook: its
// own manifest's, and those of the provider its auth id normalises to (a plan
// variant shares its base provider's key).
function genericHookEnvVars(provider: string): string[] {
  const authId = normalizeProviderIdForAuth(provider);
  return [...new Set([...getProviderEnvVars(provider), ...(authId === provider ? [] : getProviderEnvVars(authId))])];
}

// ── Provider auth detection ─────────────────────────────────────────────────
// xai/zai suppression is GATED on the provider credential: a box without that
// provider's auth must not advertise its (bundled / onboard-preset) rows.
//
// Tri-state on purpose: a provider is suppressed only when we can POSITIVELY
// confirm it has no credential (auth-profiles.json readable + no matching
// profile secret + no env key). If the profile store can't be read at all we
// return "unknown" and callers fail OPEN — a transient read error must never
// blank the picker.

// xAI: OAuth subscription profile or XAI_API_KEY env.
function xaiAuth(): AuthState {
  return providerAuthState(["xai"], ["XAI_API_KEY"]);
}
// Z.AI: api-key profile (the bundled zai extension writes zai:default; the
// "z-ai" alias is also accepted) or ZAI_API_KEY / Z_AI_API_KEY env.
function zaiAuth(): AuthState {
  return providerAuthState(["zai", "z-ai"], ["ZAI_API_KEY", "Z_AI_API_KEY"]);
}
// Moonshot (Kimi open platform): api-key profile or MOONSHOT_API_KEY env.
function moonshotAuth(): AuthState {
  return providerAuthState(["moonshot"], ["MOONSHOT_API_KEY"]);
}
// Kimi Code subscription: the bundled kimi-coding extension writes kimi:default
// (kimi-code / kimi-coding aliases accepted) or KIMI_API_KEY / KIMICODE_API_KEY env.
function kimiAuth(): AuthState {
  return providerAuthState(["kimi", "kimi-code", "kimi-coding"], ["KIMI_API_KEY", "KIMICODE_API_KEY"]);
}

// ── Plugin entry ──────────────────────────────────────────────────────────────

export default definePluginEntry({
  id: "player-one-models",
  name: "Player One Models (curated)",
  description: "Prunes provider catalogues to the gateway's curated model set",
  register(api) {
    api.logger.info("[player-one-models] registering curated suppression hooks");

    // Anthropic — keep only the curated ids. Auth-INDEPENDENT: the curated set
    // is registered/dispatchable regardless of credential so a missing or
    // mid-reauth Anthropic key surfaces as a recoverable auth error on the call,
    // never as a misleading model_not_found. Picker VISIBILITY when auth is
    // absent is gated separately, UI-side (useConnectedModels skips keyless
    // curated providers). Same reasoning for openai/codex below.
    (api as any).registerProvider({
      id: "player-one-curated-anthropic",
      label: "Anthropic (curated)",
      suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
        if (ctx.provider !== "anthropic") return undefined;
        if (isCuratedId("anthropic", ctx.modelId)) return undefined;
        return { suppress: true };
      },
    });

    // Anthropic on Vertex AI: the same rule as Anthropic's, and for a second
    // reason: Vertex authenticates with Google Cloud application default
    // credentials, which no auth profile or env key the generic hook reads
    // stands for, so a credential gate would blank a working Vertex setup.
    (api as any).registerProvider({
      id: "player-one-curated-anthropic-vertex",
      label: "Anthropic on Vertex (curated)",
      suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
        if (ctx.provider !== "anthropic-vertex") return undefined;
        if (isCuratedId("anthropic-vertex", ctx.modelId)) return undefined;
        return { suppress: true };
      },
    });

    // Amazon Bedrock: the same rule as Anthropic on Vertex's, ungated for the
    // same reason. Bedrock authenticates with the host's own AWS credentials
    // (an instance role, a profile, a key pair) as well as a Bedrock API key,
    // and no auth profile or env key the generic hook reads stands for a role,
    // so a credential gate would blank a working Bedrock setup. It is safe
    // ungated because the provider itself registers only where Bedrock can be
    // reached (resolveImplicitBedrockProvider). Only the catalogue's ids are
    // kept, so a model the catalogue does not carry is neither listed nor
    // dispatched. The one exception to "a pin the routing check leaves alone is
    // never suppressed": a Bedrock pin the catalogue neither carries nor
    // supersedes, which the check leaves in place because moving it would move
    // its data (a Geo `us.`/`eu.` or In-Region pin) or change its model (a
    // Global pin the catalogue holds out). It is refused here with the row to
    // choose, so the operator decides.
    (api as any).registerProvider({
      id: "player-one-curated-amazon-bedrock",
      label: "Amazon Bedrock (curated)",
      suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
        const provider = ctx.provider.trim().toLowerCase();
        if (provider !== "amazon-bedrock" && provider !== "bedrock" && provider !== "aws-bedrock") return undefined;
        if (isCuratedId("amazon-bedrock", ctx.modelId)) return undefined;
        return { suppress: true, errorMessage: amazonBedrockRefusal(ctx.modelId) };
      },
    });

    // OpenAI direct
    (api as any).registerProvider({
      id: "player-one-curated-openai",
      label: "OpenAI (curated)",
      suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
        if (ctx.provider !== "openai") return undefined;
        if (isCuratedId("openai", ctx.modelId)) return undefined;
        return { suppress: true };
      },
    });

    // OpenAI Codex (ChatGPT OAuth)
    (api as any).registerProvider({
      id: "player-one-curated-openai-codex",
      label: "OpenAI Codex (curated)",
      suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
        if (ctx.provider !== "openai-codex") return undefined;
        if (isCuratedId("openai-codex", ctx.modelId)) return undefined;
        return { suppress: true };
      },
    });

    // xAI (Grok) — the bundled xai provider exposes the full Grok catalogue;
    // suppress everything outside the curated xai rows so the picker shows
    // only the curated set. Gated on the xAI credential (OAuth subscription profile or
    // XAI_API_KEY) so a box without xAI auth never advertises Grok rows.
    (api as any).registerProvider({
      id: "player-one-curated-xai",
      label: "xAI (curated)",
      suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
        if (ctx.provider !== "xai") return undefined;
        if (xaiAuth() === "absent") return { suppress: true };
        if (isCuratedId("xai", ctx.modelId)) return undefined;
        return { suppress: true };
      },
    });

    // Google (Gemini) — Google discovers its models live (/models); suppress
    // everything outside the curated google rows. google-vertex is left untouched
    // (separate SA-auth provider, not curated here).
    (api as any).registerProvider({
      id: "player-one-curated-google",
      label: "Google (curated)",
      suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
        if (ctx.provider !== "google" && ctx.provider !== "gemini") return undefined;
        if (isCuratedId("google", ctx.modelId)) return undefined;
        return { suppress: true };
      },
    });

    // Cloud Ollama — curated STATIC subset; suppress any non-curated id should
    // the gateway ever discover cloud-ollama models live or merge a broader
    // onboard preset.
    (api as any).registerProvider({
      id: "player-one-curated-cloud-ollama",
      label: "Cloud Ollama (curated)",
      suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
        if (ctx.provider !== "cloud-ollama") return undefined;
        if (isCuratedId("cloud-ollama", ctx.modelId)) return undefined;
        return { suppress: true };
      },
    });

    // Z.AI (GLM) — curated like xai. The bundled zai provider extension owns
    // dispatch (endpoint selection, auth, tool-stream) and the gateway's per-run
    // registry registers the CURATED.zai rows (gated on a zai credential, see
    // register-curated-providers.ts). The onboard preset writes the full GLM
    // catalogue (glm-*-flash / -v) into config; suppression drops everything
    // outside the curated zai rows so the BUILT-IN zai shows exactly the
    // curated list.
    // Gated on the zai credential so a box without zai auth never advertises GLM.
    // NOTE: a regular OpenAI-compatible custom provider pointed at a z.ai base
    // URL has a DIFFERENT provider id, so this hook never prunes it — it shows
    // all of its discovered /models, by design.
    (api as any).registerProvider({
      id: "player-one-curated-zai",
      label: "Z.AI (curated)",
      suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
        if (ctx.provider !== "zai" && ctx.provider !== "z-ai") return undefined;
        if (zaiAuth() === "absent") return { suppress: true };
        if (isCuratedId("zai", ctx.modelId)) return undefined;
        return { suppress: true };
      },
    });

    // Moonshot (Kimi open platform) — curated like zai. The bundled moonshot
    // provider extension owns dispatch (CN endpoint selection, thinking payload
    // wrapper, auth) and the gateway's per-run registry registers the
    // CURATED.moonshot rows (gated on a moonshot credential, see
    // register-curated-providers.ts). The onboard preset writes the curated
    // catalogue into config; suppression drops anything outside the curated
    // moonshot rows (stale preset rows the catalogue has since retired) so the
    // built-in moonshot shows exactly the curated list. Gated on the moonshot
    // credential.
    (api as any).registerProvider({
      id: "player-one-curated-moonshot",
      label: "Moonshot (curated)",
      suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
        if (ctx.provider !== "moonshot") return undefined;
        if (moonshotAuth() === "absent") return { suppress: true };
        if (isCuratedId("moonshot", ctx.modelId)) return undefined;
        return { suppress: true };
      },
    });

    // Kimi Code subscription — curated like moonshot. The bundled kimi-coding
    // extension owns dispatch (api.kimi.com/coding, Anthropic Messages). Its older
    // names kimi-code and k2p5 are the kimi-for-coding row's otherIds, so a pin on
    // either parses to that row before it reaches this hook. Gated on the kimi
    // credential so a box without a Kimi Code key never advertises the rows.
    (api as any).registerProvider({
      id: "player-one-curated-kimi",
      label: "Kimi Code (curated)",
      suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
        if (ctx.provider !== "kimi" && ctx.provider !== "kimi-code" && ctx.provider !== "kimi-coding") {
          return undefined;
        }
        if (kimiAuth() === "absent") return { suppress: true };
        if (isCuratedId("kimi", ctx.modelId)) return undefined;
        return { suppress: true };
      },
    });

    // Every other curated provider: the ones that joined the catalogue without
    // a hook of their own above. The same rule as theirs, read when the hook
    // runs: with no credential for the provider (its manifest's env vars or an
    // auth profile for its id) nothing is advertised, and with one only the
    // catalogue's models are kept, so rows an older onboarding wrote into
    // config drop out. A provider with no dispatchable row (fal's image model,
    // TypeSafe's judgment model) has nothing here to prune and is left alone.
    (api as any).registerProvider({
      id: "player-one-curated-catalogue",
      label: "Curated catalogue (other providers)",
      suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
        const provider = ctx.provider.trim().toLowerCase();
        if (PROVIDERS_WITH_OWN_HOOK.has(provider) || !isCuratedProvider(provider)) return undefined;
        if (!curatedRowsForProvider(provider).some((row) => row.api !== undefined)) return undefined;
        if (providerAuthState([provider], genericHookEnvVars(provider), normalizeProviderIdForAuth) === "absent") {
          return { suppress: true };
        }
        if (isCuratedId(provider, ctx.modelId)) return undefined;
        return { suppress: true };
      },
    });

    api.logger.info("[player-one-models] all 12 curated suppression hooks registered");
  },
});
