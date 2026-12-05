// Register the curated providers into a freshly built per-run ModelRegistry so
// curated model ids resolve via registry.find() with NO 1p.json row.
//
// THE ONE PATH (dispatch source for curated models). The old boot injector that
// wrote curated rows into 1p.json is REMOVED, and so is the boot scrub
// that removed its rows again; THIS registration is now how a curated id
// dispatches. It reads the single source of truth, curated-models.ts, via
// toModelDefinition. An inline config row still WINS resolution first
// (resolveExplicitModelWithRegistry), and nothing takes one out of an
// operator's config any more -- a row left there overrides the curated
// definition of that id -- but no new curated source is written anywhere.
// It is a per-run concern because the ModelRegistry is rebuilt
// fresh for every resolveModel(Async) (see pi-model-discovery.ts discoverModels,
// which the DISPLAY catalogue now also builds from).
//
// Side effect, by design: registerProvider FULL-REPLACES a provider's models in
// the registry (model-registry.js applyProviderConfig), so for these providers
// the registry holds the curated set only -- pi-ai's stale built-ins (e.g.
// older Claude/GPT snapshots) drop out. This is the v2-intended "curated only"
// shrink. It stays user-invisible today: dispatch of curated/configured models
// resolves via inline config first, and the display catalogue already hides
// non-curated built-ins via the player-one-models suppress hooks. Off-menu pins are
// healed by model-routing-check and the model-fallback chain.

import type { ModelRegistry as PiModelRegistry } from "@earendil-works/pi-coding-agent/core/model-registry";
import { isProviderExtensionInstalled } from "../canon/provider-extension-installed.js";
import { curatedProviderApi, curatedRowsForProvider, toModelDefinition, type CuratedModel } from "./curated-models.js";

type ProviderConfigInput = Parameters<PiModelRegistry["registerProvider"]>[1];

// validateProviderConfig requires `apiKey` (or `oauth`) for a non-empty
// `models[]`. This value is INERT: the registry only consults it through
// authStorage's *fallback* resolver (used when the auth-profile store has no
// credential for the provider) and never places it in an Authorization header
// (we never set `authHeader`). Real auth for anthropic / openai / openai-codex
// flows through auth-profiles, unchanged -- exactly what the boot injector
// relies on today (it deliberately writes no apiKey either).
export const INERT_REGISTRATION_API_KEY = "player-one-curated-registration"; // pragma: allowlist secret -- secret-scan-ok: inert marker

/** One curated provider's registry connection: its id and how pi reaches it. */
export interface CuratedRegistryProvider {
  id: string;
  baseUrl: string;
  api: string;
  /** Per-provider auth key. Defaults to the inert sentinel (auth via
   *  auth-profiles); cloud-ollama overrides it with its real operator key. */
  apiKey?: string;
  /**
   * A base URL per wire API, for a provider that serves several APIs from
   * different paths (a gateway with a responses path for some models and a
   * messages path for others). A row whose `api` has an entry is registered at
   * that URL; every other row uses `baseUrl`.
   */
  baseUrlByApi?: Readonly<Record<string, string>>;
  /**
   * The rows the connected accounts are served, where the provider says so per account (GitHub Copilot: its plan and
   * its Copilot settings, `agents/providers/github-copilot-models.ts`). Only those rows are registered, so the picker,
   * routing and Arc's endpoint offer nothing the account cannot run. Unset: every row.
   */
  servedModelIds?: ReadonlySet<string>;
}

/**
 * The ChatGPT subscription's connection: the `openai-codex` provider a ChatGPT
 * sign-in serves, the ChatGPT backend it is reached on, and the Codex wire.
 * Exported because the protocol proxy carries that sign-in to this connection
 * and to nothing else (gateway/protocol-proxy-inference.ts).
 */
export const OPENAI_CODEX_REGISTRY_PROVIDER: Readonly<CuratedRegistryProvider> = {
  id: "openai-codex",
  baseUrl: "https://chatgpt.com/backend-api",
  api: "openai-codex-responses",
};

// The fixed-connection curated providers, registered unconditionally (their
// auth resolves via auth-profiles, so registering them keyless is safe). The
// credential-gated providers (google / cloud-ollama / xai / zai) are pushed
// below only when a real credential exists -- see registerCuratedProviders.
const CURATED_REGISTRY_PROVIDERS: readonly CuratedRegistryProvider[] = [
  {
    id: "anthropic",
    baseUrl: "https://api.anthropic.com",
    api: "anthropic-messages",
  },
  {
    id: "openai",
    baseUrl: "https://api.openai.com/v1",
    api: "openai-responses",
  },
  OPENAI_CODEX_REGISTRY_PROVIDER,
];

// Auth-gated curated providers: registered ONLY when a real credential exists
// (caller decides -- see resolveCuratedProviderGates in pi-model-discovery.ts).
// Registering these unconditionally would not be behaviour-neutral: with no
// credential, a google / cloud-ollama model id would resolve via registry.find()
// and then fail auth, where today it falls through to the dynamic/fallback path.
// The boot injector matches this -- it only writes google rows when a credential
// is present, and only reconciles cloud-ollama when the operator added it.
//
// cloud-ollama: the caller passes the connection's key (its auth profile) as
// cloudOllamaApiKey; the retired credentials file and the config's inline key
// are not read (plan one-provider-connection, phase 7). It is registered as the
// provider's real apiKey, so the authStorage fallback resolver uses it for
// dispatch.
// google: a pi-ai bundled provider; auth resolves via auth-profiles, so
// its registered apiKey stays the inert sentinel. toRegistryModels filters to
// api+cost rows, so google's display-only specialists (image / live-translate)
// are dropped automatically.
const GOOGLE_REGISTRY_PROVIDER: CuratedRegistryProvider = {
  id: "google",
  baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  api: "google-generative-ai",
};
const CLOUD_OLLAMA_REGISTRY_PROVIDER: CuratedRegistryProvider = {
  id: "cloud-ollama",
  baseUrl: "https://ollama.com",
  api: "ollama",
};
// Z.AI (GLM). Gated on a zai credential like google -- with no key a GLM id
// would resolve via registry.find() and then fail auth, where today it falls
// through to the dynamic/fallback path. The bundled zai extension owns real
// dispatch (endpoint selection, tool-stream, auth via the zai:default
// auth-profile), so the registered apiKey stays the inert sentinel and the
// baseUrl is the Global endpoint -- a registry.find() fallback connection only;
// the extension's onboard config (with the operator's actual endpoint) wins
// resolution first via inline-config precedence.
const ZAI_REGISTRY_PROVIDER: CuratedRegistryProvider = {
  id: "zai",
  baseUrl: "https://api.z.ai/api/paas/v4",
  api: "openai-completions",
};
// xAI (Grok). Like zai, dispatch flows through the bundled xai provider
// extension (OAuth subscription auth); these connection facts mirror it
// (api.x.ai/v1) so registering is behaviour-neutral and makes the SAME
// registry drive both display and registry.find dispatch. Gated on a xai
// credential (env or the xai:default auth-profile). The API is the
// catalogue's (curatedProviderApi), read at registration; an instance's
// configured `models.providers.xai.api` still wins at dispatch (#867).
const XAI_REGISTRY_PROVIDER: Omit<CuratedRegistryProvider, "api"> = {
  id: "xai",
  baseUrl: "https://api.x.ai/v1",
};
// Moonshot (Kimi open platform). Like zai: the bundled moonshot extension owns
// real dispatch (CN endpoint selection, thinking payload wrapper, auth via the
// moonshot:default profile); this registration mirrors its default connection
// (api.moonshot.ai/v1, openai-completions) so registry.find() resolves curated
// Kimi ids with no config row. Gated on a moonshot credential.
const MOONSHOT_REGISTRY_PROVIDER: CuratedRegistryProvider = {
  id: "moonshot",
  baseUrl: "https://api.moonshot.ai/v1",
  api: "openai-completions",
};
// Kimi (Kimi Code subscription). Dispatch flows through the bundled
// kimi-coding extension (api.kimi.com/coding, Anthropic Messages, auth via the
// kimi:default profile); these connection facts mirror it so the SAME registry
// drives display and registry.find dispatch. Gated on a kimi credential.
const KIMI_REGISTRY_PROVIDER: CuratedRegistryProvider = {
  id: "kimi",
  baseUrl: "https://api.kimi.com/coding/",
  api: "anthropic-messages",
};

/**
 * Curated providers registered as implicit models.json providers on their
 * cloud's own credentials (agents/models-config.providers.ts), not here:
 * Anthropic on Vertex and Amazon Bedrock. Neither is ever registered by the
 * generic gate, whose inert registration key would reach Bedrock's adapter as
 * a bearer token, and whose fixed base URL cannot carry a region.
 */
export const MODELS_JSON_CURATED_PROVIDER_IDS = ["anthropic-vertex", "amazon-bedrock"] as const;

// Every provider wired by hand above, and those registered through models.json.
// The generic path (`gatedProviders`) never registers one of these, so each
// provider is registered by one rule.
const HAND_WIRED_PROVIDER_IDS: ReadonlySet<string> = new Set([
  ...[
    ...CURATED_REGISTRY_PROVIDERS,
    GOOGLE_REGISTRY_PROVIDER,
    CLOUD_OLLAMA_REGISTRY_PROVIDER,
    ZAI_REGISTRY_PROVIDER,
    XAI_REGISTRY_PROVIDER,
    MOONSHOT_REGISTRY_PROVIDER,
    KIMI_REGISTRY_PROVIDER,
  ].map((provider) => provider.id),
  ...MODELS_JSON_CURATED_PROVIDER_IDS,
]);

/** Whether a provider has its own registration rule here, outside the generic gate. */
export function isHandWiredCuratedProvider(id: string): boolean {
  return HAND_WIRED_PROVIDER_IDS.has(id.trim().toLowerCase());
}

export interface CuratedProviderRegistrationOptions {
  /** Register the curated google models. Gate on a real google credential. */
  registerGoogle?: boolean;
  /** Register the curated xAI Grok models. Gate on a real xai credential. */
  registerXai?: boolean;
  /** Register the curated Z.AI GLM models. Gate on a real zai credential. */
  registerZai?: boolean;
  /** Register the curated Moonshot (Kimi platform) models. Gate on a real moonshot credential. */
  registerMoonshot?: boolean;
  /** Register the curated Kimi Code subscription models. Gate on a real kimi credential. */
  registerKimi?: boolean;
  /**
   * The operator's cloud-ollama API key. When non-empty, the curated
   * cloud-ollama models are registered with this real key so the authStorage
   * fallback resolver uses it for dispatch; absent => cloud-ollama not
   * registered (behaviour-neutral on instances that never configured it).
   */
  cloudOllamaApiKey?: string;
  /**
   * The other curated providers to register: each passed the generic gate
   * (a catalogue file, a KNOWN_PROVIDERS entry marked curated, and a
   * credential; see resolveCuratedProviderGates in pi-model-discovery.ts),
   * which also supplies the connection. Registered with the inert key, like
   * zai: the provider's extension and its auth profile own real dispatch. A
   * hand-wired provider in this list is ignored.
   */
  gatedProviders?: readonly CuratedRegistryProvider[];
  /**
   * Override for checking whether a provider's extension is installed.
   * Defaults to the leaf manifest check `isProviderExtensionInstalled`, so
   * unmounted extensions never surface curated models directly while
   * virtual-account models continue to register via `registerVirtualAccountProviders`.
   */
  isProviderInstalled?: (providerId: string) => boolean;
}

function toRegistryModels(
  rows: readonly CuratedModel[],
  baseUrlByApi?: Readonly<Record<string, string>>,
): NonNullable<ProviderConfigInput["models"]> {
  // Only dispatchable rows: `api` set AND `cost` present. pi-ai's calculateCost
  // reads model.cost.input with no guard, so a cost-less row would throw at
  // runtime. Every api-bearing curated row carries cost; the filter is a
  // belt-and-braces guard.
  return rows
    .filter((m) => Boolean(m.api && m.cost))
    .map((m) => {
      const def = toModelDefinition(m);
      // pi takes a model's own baseUrl over the provider's.
      const baseUrl = def.api ? baseUrlByApi?.[def.api] : undefined;
      return {
        ...(baseUrl ? { baseUrl } : {}),
        id: def.id,
        name: def.name,
        api: def.api,
        reasoning: def.reasoning,
        input: def.input,
        cost: def.cost,
        contextWindow: def.contextWindow,
        maxTokens: def.maxTokens,
        // Wire-level compat overrides (e.g. supportsToolSearch on gpt-5.4+):
        // provider-composer spreads the definition onto the composed model, so
        // this lands on pi-ai Model.compat for dispatch.
        compat: def.compat,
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
  const isInstalled = options?.isProviderInstalled ?? isProviderExtensionInstalled;
  const providers: CuratedRegistryProvider[] = CURATED_REGISTRY_PROVIDERS.filter((provider) =>
    isInstalled(provider.id),
  );
  if (options?.registerGoogle && isInstalled(GOOGLE_REGISTRY_PROVIDER.id)) {
    providers.push(GOOGLE_REGISTRY_PROVIDER);
  }
  const xaiApi =
    options?.registerXai && isInstalled(XAI_REGISTRY_PROVIDER.id)
      ? curatedProviderApi(XAI_REGISTRY_PROVIDER.id)
      : undefined;
  if (xaiApi) {
    providers.push({ ...XAI_REGISTRY_PROVIDER, api: xaiApi });
  }
  if (options?.registerZai && isInstalled(ZAI_REGISTRY_PROVIDER.id)) {
    providers.push(ZAI_REGISTRY_PROVIDER);
  }
  if (options?.registerMoonshot && isInstalled(MOONSHOT_REGISTRY_PROVIDER.id)) {
    providers.push(MOONSHOT_REGISTRY_PROVIDER);
  }
  if (options?.registerKimi && isInstalled(KIMI_REGISTRY_PROVIDER.id)) {
    providers.push(KIMI_REGISTRY_PROVIDER);
  }
  const cloudOllamaApiKey = options?.cloudOllamaApiKey?.trim();
  if (cloudOllamaApiKey && (isInstalled(CLOUD_OLLAMA_REGISTRY_PROVIDER.id) || isInstalled("ollama"))) {
    providers.push({ ...CLOUD_OLLAMA_REGISTRY_PROVIDER, apiKey: cloudOllamaApiKey });
  }
  for (const gated of options?.gatedProviders ?? []) {
    if (!isHandWiredCuratedProvider(gated.id) && isInstalled(gated.id)) {
      providers.push({
        id: gated.id,
        baseUrl: gated.baseUrl,
        api: gated.api,
        ...(gated.baseUrlByApi ? { baseUrlByApi: gated.baseUrlByApi } : {}),
        ...(gated.servedModelIds ? { servedModelIds: gated.servedModelIds } : {}),
      });
    }
  }
  for (const provider of providers) {
    try {
      // The provider's rows are read here, at registration, so a registry built
      // after a catalogue swap registers the catalogue in hand.
      const served = provider.servedModelIds;
      const rows = curatedRowsForProvider(provider.id).filter((row) => !served || served.has(row.id));
      const models = toRegistryModels(rows, provider.baseUrlByApi);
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
        `[curated-registry] failed to register ${provider.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
