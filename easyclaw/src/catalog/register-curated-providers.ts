// Register the curated providers into a freshly built per-run ModelRegistry so
// curated model ids resolve via registry.find() with NO openclaw.json row.
//
// This is model-system v2 stage 2: dispatch resolving curated models from the
// gateway catalogue instead of from the rows the boot injector writes into
// openclaw.json. While the injector still runs it is behaviour-neutral for
// users -- model resolution checks inline config rows first
// (resolveExplicitModelWithRegistry), so those still win; this registration is
// the path that takes over once the injector is removed (stage 7). It is a
// per-run concern because the ModelRegistry is rebuilt fresh for every
// resolveModel(Async) (see pi-model-discovery.ts discoverModels).
//
// Side effect, by design: registerProvider FULL-REPLACES a provider's models in
// the registry (model-registry.js applyProviderConfig), so for these providers
// the registry holds the curated set only -- pi-ai's stale built-ins (e.g.
// older Claude/GPT snapshots) drop out. This is the v2-intended "curated only"
// shrink. It stays user-invisible today: dispatch of curated/configured models
// resolves via inline config first, and the display catalogue already hides
// non-curated built-ins via the easy-models suppress hooks. Off-menu pins are
// healed by model-routing-check and the model-fallback chain.

import type { ModelRegistry as PiModelRegistry } from "@mariozechner/pi-coding-agent";
import { CURATED, toModelDefinition, type CuratedModel } from "./curated-models.js";

type ProviderConfigInput = Parameters<PiModelRegistry["registerProvider"]>[1];

// validateProviderConfig requires `apiKey` (or `oauth`) for a non-empty
// `models[]`. This value is INERT: the registry only consults it through
// authStorage's *fallback* resolver (used when the auth-profile store has no
// credential for the provider) and never places it in an Authorization header
// (we never set `authHeader`). Real auth for anthropic / openai / openai-codex
// flows through auth-profiles, unchanged -- exactly what the boot injector
// relies on today (it deliberately writes no apiKey either).
const INERT_REGISTRATION_API_KEY = "easy-curated-registration"; // pragma: allowlist secret

interface CuratedRegistryProvider {
  id: string;
  baseUrl: string;
  api: string;
  rows: readonly CuratedModel[];
  /** Per-provider auth key. Defaults to the inert sentinel (auth via
   *  auth-profiles); cloud-ollama overrides it with its real operator key. */
  apiKey?: string;
}

// The fixed-connection curated providers the boot injector also writes
// unconditionally (mirror of inject-curated-models PROVIDER_SPECS). xai carries
// no `api` and dispatches through its bundled provider, so it is not registered.
const CURATED_REGISTRY_PROVIDERS: readonly CuratedRegistryProvider[] = [
  {
    id: "anthropic",
    baseUrl: "https://api.anthropic.com",
    api: "anthropic-messages",
    rows: CURATED.anthropic,
  },
  {
    id: "openai",
    baseUrl: "https://api.openai.com/v1",
    api: "openai-responses",
    rows: CURATED.openai,
  },
  {
    id: "openai-codex",
    baseUrl: "https://chatgpt.com/backend-api",
    api: "openai-codex-responses",
    rows: CURATED.codex,
  },
];

// Auth-gated curated providers: registered ONLY when a real credential exists
// (caller decides -- see resolveCuratedProviderGates in pi-model-discovery.ts).
// Registering these unconditionally would not be behaviour-neutral: with no
// credential, a google / cloud-ollama model id would resolve via registry.find()
// and then fail auth, where today it falls through to the dynamic/fallback path.
// The boot injector matches this -- it only writes google rows when a credential
// is present, and only reconciles cloud-ollama when the operator added it.
//
// cloud-ollama: its operator key lives in openclaw.json today; the scrub
// migrates it into a credentials file (<state>/credentials/cloud-ollama-api-key)
// and the caller passes it here as cloudOllamaApiKey. It is registered as the
// provider's real apiKey, so the authStorage fallback resolver uses it for
// dispatch -- the key comes from the file, never from config.
// google: a pi-ai bundled provider; auth resolves via auth-profiles / env, so
// its registered apiKey stays the inert sentinel. toRegistryModels filters to
// api+cost rows, so google's display-only specialists (image / live-translate)
// are dropped automatically.
const GOOGLE_REGISTRY_PROVIDER: CuratedRegistryProvider = {
  id: "google",
  baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  api: "google-generative-ai",
  rows: CURATED.google,
};
const CLOUD_OLLAMA_REGISTRY_PROVIDER: CuratedRegistryProvider = {
  id: "cloud-ollama",
  baseUrl: "https://ollama.com",
  api: "ollama",
  rows: CURATED.cloudOllama,
};

export interface CuratedProviderRegistrationOptions {
  /** Register the curated google models. Gate on a real google credential. */
  registerGoogle?: boolean;
  /**
   * The operator's cloud-ollama API key, read from the credentials file (the
   * scrub migrates it out of openclaw.json). When non-empty, the curated
   * cloud-ollama models are registered with this real key so the authStorage
   * fallback resolver uses it for dispatch; absent => cloud-ollama not
   * registered (behaviour-neutral on instances that never configured it).
   */
  cloudOllamaApiKey?: string;
}

function toRegistryModels(
  rows: readonly CuratedModel[],
): NonNullable<ProviderConfigInput["models"]> {
  // Only dispatchable rows: `api` set AND `cost` present. pi-ai's calculateCost
  // reads model.cost.input with no guard, so a cost-less row would throw at
  // runtime. Every api-bearing curated row carries cost; the filter is a
  // belt-and-braces guard.
  return rows
    .filter((m) => Boolean(m.api && m.cost))
    .map((m) => {
      const def = toModelDefinition(m);
      return {
        id: def.id,
        name: def.name,
        api: def.api,
        reasoning: def.reasoning,
        input: def.input,
        cost: def.cost,
        contextWindow: def.contextWindow,
        maxTokens: def.maxTokens,
      };
    }) as NonNullable<ProviderConfigInput["models"]>;
}

/**
 * Register the fixed-connection curated providers into a per-run ModelRegistry.
 * Fail-open: any registration error is logged and skipped so model resolution
 * never breaks (discoverModels is on the dispatch hot path; the existing
 * config / models.json path keeps working if this no-ops).
 */
export function registerCuratedProviders(
  registry: Pick<PiModelRegistry, "registerProvider">,
  options?: CuratedProviderRegistrationOptions,
): void {
  const providers: CuratedRegistryProvider[] = [...CURATED_REGISTRY_PROVIDERS];
  if (options?.registerGoogle) {
    providers.push(GOOGLE_REGISTRY_PROVIDER);
  }
  const cloudOllamaApiKey = options?.cloudOllamaApiKey?.trim();
  if (cloudOllamaApiKey) {
    providers.push({ ...CLOUD_OLLAMA_REGISTRY_PROVIDER, apiKey: cloudOllamaApiKey });
  }
  for (const provider of providers) {
    try {
      const models = toRegistryModels(provider.rows);
      if (models.length === 0) {
        continue;
      }
      registry.registerProvider(provider.id, {
        baseUrl: provider.baseUrl,
        api: provider.api as ProviderConfigInput["api"],
        apiKey: provider.apiKey ?? INERT_REGISTRATION_API_KEY,
        models,
      });
    } catch (err) {
      console.error(
        `[curated-registry] failed to register ${provider.id}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}
