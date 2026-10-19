import fs from "node:fs";
import path from "node:path";
import type { Api, Credential, CredentialInfo, CredentialStore, Provider } from "@earendil-works/pi-ai";
import { ModelRegistry } from "@earendil-works/pi-coding-agent/core/model-registry";
import { ModelRuntime } from "@earendil-works/pi-coding-agent/core/model-runtime";
import { curatedProviderApi, isCuratedProvider } from "../catalog/curated-models.js";
import {
  isHandWiredCuratedProvider,
  registerCuratedProviders,
  type CuratedRegistryProvider,
} from "../catalog/register-curated-providers.js";
import { resolveCredentialLayout } from "../config/credential-paths.js";
import { getRuntimeConfigSnapshot } from "../config/io.js";
import { resolveStateDir } from "../config/paths.js";
import { getProviderEnvVars } from "../secrets/provider-env-vars.js";
import { isVaultNativeInstallation } from "../vault/installation-profile.js";
import { isVaultCutoverCredential } from "../vault/migration/cutover-marker.js";
import { isPlatformCredentialEnvironmentKey } from "../vault/platform-credential-env.js";
import { ensureAuthProfileStore } from "./auth-profiles.js";
import { getApiProvider } from "./pi-api-registry.js";
import { resolvePiCredentialMapFromStore, type PiCredentialMap } from "./pi-auth-credentials.js";
import { loadPiNativeRuntimeProviders, loadPiRadiusProviderFactory } from "./pi-native-providers.js";
import { normalizeProviderIdForAuth } from "./provider-id.js";
import { getDiscoveredModels, maybeRefreshProviderDiscovery } from "./providers/discovery-cache.js";
import { isCuratedKnownProvider, KNOWN_PROVIDERS } from "./providers/known-providers.js";
import { readProviders } from "./providers/store.js";
import { registerTestHarnessProvider } from "./test-harness/registry.js";

export { ModelRegistry };

/**
 * In-memory pi-ai CredentialStore seeded from auth-profiles. Replaces the old
 * AuthStorage in-memory shim: pi 0.8x takes a caller-supplied CredentialStore
 * via ModelRuntime.create, so the version-probing adapter is gone. Dispatch
 * auth still resolves per request through auth-profiles; this store exists so
 * pi's availability/auth-status surfaces see the same credentials, and so the
 * runtime API key override keeps its old synchronous write path.
 */
export class AuthProfilesCredentialStore implements CredentialStore {
  private readonly credentials = new Map<string, Credential>();
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(initial: PiCredentialMap) {
    for (const [provider, credential] of Object.entries(initial)) {
      this.credentials.set(provider, credential as Credential);
    }
  }

  /** Serialize modify()/delete() per provider so refreshes cannot interleave. */
  private enqueue<T>(providerId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(providerId) ?? Promise.resolve();
    const next = prev.then(task, task);
    this.chains.set(
      providerId,
      next.catch(() => undefined),
    );
    return next;
  }

  read(providerId: string): Promise<Credential | undefined> {
    return Promise.resolve(this.credentials.get(providerId));
  }

  list(): Promise<readonly CredentialInfo[]> {
    return Promise.resolve(
      [...this.credentials.entries()].map(([providerId, credential]) => ({
        providerId,
        type: credential.type,
      })),
    );
  }

  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ): Promise<Credential | undefined> {
    return this.enqueue(providerId, async () => {
      const next = await fn(this.credentials.get(providerId));
      if (next === undefined) {
        this.credentials.delete(providerId);
      } else {
        this.credentials.set(providerId, next);
      }
      return next;
    });
  }

  delete(providerId: string): Promise<void> {
    return this.enqueue(providerId, async () => {
      this.credentials.delete(providerId);
    });
  }

  /**
   * Synchronous runtime override, preserved from the old AuthStorage shim:
   * run/compact resolve the per-request key from auth-profiles and inject it
   * here so pi request preparation sees it immediately.
   */
  setRuntimeApiKey(provider: string, apiKey: string): void {
    this.credentials.set(provider, { type: "api_key", key: apiKey });
  }
}

/**
 * Registry facade handed to callers. pi 0.8x's ModelRegistry wraps a
 * ModelRuntime; createAgentSession wants the runtime itself, so carry it
 * (and the seeded credential store) alongside the synchronous facade.
 */
export class DiscoveredModelRegistry extends ModelRegistry {
  constructor(
    readonly modelRuntime: ModelRuntime,
    readonly profileCredentials: AuthProfilesCredentialStore, // secret-scan-ok: type annotation only
  ) {
    super(modelRuntime);
  }
}

export type DiscoverModelsOptions = {
  deferInitialRefresh?: boolean;
  /** Override API lookup for callers that need an immutable transport surface. */
  apiProviderResolver?: (api: Api) => Pick<Provider, "stream" | "streamSimple"> | undefined;
  /** Disable extension/custom-provider background refresh at hard trust boundaries. */
  refreshProviderDiscovery?: boolean;
};

const DEFER_MODEL_RUNTIME_BOOTSTRAP_ENV = "PLAYER_ONE_PI_DEFER_MODEL_RUNTIME_BOOTSTRAP";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function scrubLegacyStaticAuthJsonEntries(pathname: string): void {
  if (process.env.PLAYER_ONE_AUTH_STORE_READONLY === "1") {
    return;
  }
  if (!fs.existsSync(pathname)) {
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(pathname, "utf8")) as unknown;
  } catch {
    return;
  }
  if (!isRecord(parsed)) {
    return;
  }

  let changed = false;
  for (const [provider, value] of Object.entries(parsed)) {
    if (!isRecord(value)) {
      continue;
    }
    if (value.type !== "api_key") {
      continue;
    }
    delete parsed[provider];
    changed = true;
  }

  if (!changed) {
    return;
  }

  if (Object.keys(parsed).length === 0) {
    fs.rmSync(pathname, { force: true });
    return;
  }

  fs.writeFileSync(pathname, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
  fs.chmodSync(pathname, 0o600);
}

function resolvePiCredentials(agentDir: string): PiCredentialMap {
  const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
  return resolvePiCredentialMapFromStore(store);
}

const CLOUD_OLLAMA_API_KEY_FILE = "cloud-ollama-api-key";

// The operator's cloud-ollama key, read from the credentials file the retired
// boot scrub migrated it into (<state>/credentials/cloud-ollama-api-key) -- NOT
// from 1p.json. Returns the trimmed key, or undefined when absent (the
// common case: most instances never configured cloud-ollama). Fail-open.
function readCloudOllamaApiKey(): string | undefined {
  try {
    const stateDir = resolveStateDir();
    const file = path.join(resolveCredentialLayout({ stateDir }).stateCredentialsDir, CLOUD_OLLAMA_API_KEY_FILE);
    const raw = fs.readFileSync(file, "utf8").trim();
    return raw.length > 0 ? raw : undefined;
  } catch {
    return undefined;
  }
}

// The operator's cloud-ollama key as it sits in 1p.json, read LAST --
// behind the auth profile and behind the credentials file. The boot scrub that
// mirrored it into that file is gone, so on a legacy-compatible install this is
// where the key actually lives; without this source cloud-ollama would silently
// stop registering for anyone whose key was only ever in the config.
//
// Never consulted after a vault cutover, and never on a vault-native install:
// those installations disable inline config credentials deliberately, and a
// registration source must not be the hole in that. The predicate is the leaf
// module on purpose (see cutover-marker.ts) -- importing it through
// auth-profiles would drag the secrets runtime onto this per-run path.
//
// Fail-open like every other read here: no snapshot (very early boot), no key,
// or any throw means "no config source", not "no cloud-ollama".
function readCloudOllamaConfigApiKey(agentDir: string): string | undefined {
  try {
    if (isVaultNativeInstallation()) {
      return undefined;
    }
    const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    const cutover = Object.values(store.profiles).some(
      (credential /* secret-scan-ok: credential object, not a literal */) =>
        credential?.provider === "cloud-ollama" && isVaultCutoverCredential(credential),
    );
    if (cutover) {
      return undefined;
    }
    const providers = getRuntimeConfigSnapshot()?.models?.providers as
      | Record<string, { apiKey?: unknown } | undefined>
      | undefined;
    const raw = providers?.["cloud-ollama"]?.apiKey; // secret-scan-ok: read from the operator's own config
    return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
  } catch {
    return undefined;
  }
}

// An env key counts as the operator's credential unless it is a platform
// credential (GOOGLE_API_KEY is Fold's embedding key, GROQ_API_KEY Player One
// Provider's): a provider that has only one of those is not connected.
function hasOperatorEnvKey(envVar: string): boolean {
  return !isPlatformCredentialEnvironmentKey(envVar) && (process.env[envVar] ?? "").trim().length > 0;
}

// The generic gate, for every curated provider not wired by hand in
// register-curated-providers.ts. A provider registers when it has all three:
// a catalogue file (isCuratedProvider), a KNOWN_PROVIDERS entry marked
// curated (which gives its connection), and a credential, meaning one of the
// env vars its plugin manifest declares or an auth profile for its id. A
// provider joins by getting those three things; nothing here names it.
// `credentials` is undefined when the auth store could not be read, and then
// only the env vars count, the same fail-open shape as the hand-wired gates.
function resolveGenericCuratedProviders(credentials: PiCredentialMap | undefined): CuratedRegistryProvider[] {
  const providers: CuratedRegistryProvider[] = [];
  for (const known of Object.values(KNOWN_PROVIDERS)) {
    if (!known.curated || isHandWiredCuratedProvider(known.id) || !isCuratedProvider(known.id)) {
      continue;
    }
    // Ids compare through the auth-id normaliser, so a plan variant and its
    // base provider share one credential (a key stored as `<base>:default`
    // lights up the plan's rows, and the other way round).
    const authId = normalizeProviderIdForAuth(known.id);
    const envVars = new Set([...getProviderEnvVars(known.id), ...getProviderEnvVars(authId)]);
    const hasEnvKey = [...envVars].some(hasOperatorEnvKey);
    const hasProfile = Object.keys(credentials ?? {}).some((id) => normalizeProviderIdForAuth(id) === authId);
    // An entry that names no API leaves it to the catalogue (#867).
    const api = known.api ?? curatedProviderApi(known.id);
    if ((hasEnvKey || hasProfile) && api) {
      providers.push({
        id: known.id,
        baseUrl: known.baseUrl,
        api,
        ...(known.baseUrlByApi ? { baseUrlByApi: known.baseUrlByApi } : {}),
      });
    }
  }
  return providers;
}

// Decide which auth-gated curated providers to register (google, cloud-ollama).
// They are registered only when a real credential exists, so resolution is
// behaviour-neutral on instances that never configured them (matching the boot
// injector). google: env key or a google/gemini auth-profile (the store read is
// mtime-cached, so cheap on the per-run dispatch path). cloud-ollama: the key
// from auth-profiles (providers.connect) or, for older tenants, the legacy
// credentials file. Fail-open: any error => fixed providers only.
/** Exported for tests: the registration gate's source order is the contract. */
export function resolveCuratedProviderGates(agentDir: string): {
  registerGoogle: boolean;
  registerXai: boolean;
  registerZai: boolean;
  registerMoonshot: boolean;
  registerKimi: boolean;
  cloudOllamaApiKey?: string;
  gatedProviders: CuratedRegistryProvider[];
} {
  let registerGoogle = ["GEMINI_API_KEY", "GOOGLE_API_KEY"].some(hasOperatorEnvKey);
  // xai gate: env key or the xai:default auth-profile (OAuth subscription OR
  // XAI_API_KEY). With no credential, grok ids fall through to the bundled xai
  // provider's dynamic resolution, exactly as before this registration existed.
  let registerXai = (process.env.XAI_API_KEY ?? "").trim().length > 0;
  // zai gate (Global / CN / Coding-Plan all share the zai:default profile):
  // env key or a zai auth-profile (the bundled extension's auth writes
  // zai:default; the "z-ai" alias is also accepted). Same fail-open shape as
  // google -- with no credential, GLM ids fall through to the dynamic path.
  let registerZai = false;
  for (const envVar of ["ZAI_API_KEY", "Z_AI_API_KEY"]) {
    if ((process.env[envVar] ?? "").trim().length > 0) {
      registerZai = true;
      break;
    }
  }
  // moonshot gate (open platform, .ai + .cn endpoints share the moonshot:default
  // profile): env key or a moonshot auth-profile. Same fail-open shape as zai --
  // with no credential, Kimi platform ids fall through to the dynamic path.
  let registerMoonshot = (process.env.MOONSHOT_API_KEY ?? "").trim().length > 0;
  // kimi gate (Kimi Code subscription): env key or the kimi:default auth-profile
  // (the bundled kimi-coding extension writes kimi:default; the kimi-code /
  // kimi-coding aliases are also accepted).
  let registerKimi = false;
  for (const envVar of ["KIMI_API_KEY", "KIMICODE_API_KEY"]) {
    if ((process.env[envVar] ?? "").trim().length > 0) {
      registerKimi = true;
      break;
    }
  }
  try {
    const credentials = resolvePiCredentials(agentDir);
    if (!registerGoogle && credentials.google) {
      registerGoogle = true;
    }
    if (!registerXai && credentials.xai) {
      registerXai = true;
    }
    if (!registerZai && (credentials.zai || credentials["z-ai"])) {
      registerZai = true;
    }
    if (!registerMoonshot && credentials.moonshot) {
      registerMoonshot = true;
    }
    if (!registerKimi && (credentials.kimi || credentials["kimi-code"] || credentials["kimi-coding"])) {
      registerKimi = true;
    }
    const cloudOllamaCredential = credentials["cloud-ollama"]; // secret-scan-ok: credential object read, not a literal secret
    const cloudOllamaKey = cloudOllamaCredential?.type === "api_key" ? cloudOllamaCredential.key.trim() : "";
    return {
      registerGoogle,
      registerXai,
      registerZai,
      registerMoonshot,
      registerKimi,
      cloudOllamaApiKey: cloudOllamaKey || readCloudOllamaApiKey() || readCloudOllamaConfigApiKey(agentDir), // secret-scan-ok: value is read from auth storage, the credentials file, then config
      gatedProviders: resolveGenericCuratedProviders(credentials),
    };
  } catch {
    // fail-open: fall back to the env-only gates
  }
  return {
    registerGoogle,
    registerXai,
    registerZai,
    registerMoonshot,
    registerKimi,
    cloudOllamaApiKey: readCloudOllamaApiKey() || readCloudOllamaConfigApiKey(agentDir),
    gatedProviders: resolveGenericCuratedProviders(undefined),
  };
}

// Compatibility helpers for pi-coding-agent 0.50+ (discover* helpers removed).
// The name predates pi 0.8x: what is "discovered" is the auth-profiles
// credential snapshot, returned as a pi-ai CredentialStore.
export function discoverAuthStorage(agentDir: string): AuthProfilesCredentialStore {
  const credentials = resolvePiCredentials(agentDir);
  const authPath = path.join(agentDir, "auth.json");
  scrubLegacyStaticAuthJsonEntries(authPath);
  return new AuthProfilesCredentialStore(credentials);
}

// Inert per-provider key for discovered custom-URL providers (model-system v2
// step 6). Like the curated registration, real dispatch auth flows through
// auth-profiles; this only satisfies validateProviderConfig (which requires a
// key for a non-empty models[]). authHeader is never set, so it is not sent.
const DISCOVERED_REGISTRATION_API_KEY = "player-one-discovered-registration"; // pragma: allowlist secret

type DiscoveredProviderConfigInput = Parameters<ModelRegistry["registerProvider"]>[1];

/**
 * Register custom-URL providers' DISCOVERED models into the per-run registry from
 * the stale-while-revalidate cache (model-system v2 step 6). A discovery=true
 * provider's models live in the discovery cache, not in the config -- this is
 * how they resolve via registry.find(). Sync (reads the
 * cache + store, no network); a background refresh is kicked separately. Fail-open.
 */
/** Exported for tests. */
export function registerDiscoveredProviders(registry: Pick<ModelRegistry, "registerProvider">): void {
  let providers: ReturnType<typeof readProviders>;
  try {
    providers = readProviders();
  } catch {
    return;
  }
  for (const rec of providers) {
    if (!rec.discovery || !rec.enabled || !rec.baseUrl) {
      continue;
    }
    // A curated built-in's models are its catalogue rows, registered above by
    // registerCuratedProviders. This runs after it and would REPLACE them with
    // whatever the live /models returns, so a store record connected with
    // discovery on before the provider was curated is skipped here, whatever
    // its stored flag says.
    if (isCuratedKnownProvider(rec.id)) {
      continue;
    }
    const discovered = getDiscoveredModels(rec.id);
    if (discovered.length === 0) {
      continue;
    }
    try {
      registry.registerProvider(rec.id, {
        baseUrl: rec.baseUrl,
        api: (rec.api ?? "openai-completions") as DiscoveredProviderConfigInput["api"],
        apiKey: DISCOVERED_REGISTRATION_API_KEY,
        models: discovered.map((model) => ({
          id: model.id,
          name: model.name,
          api: rec.api as DiscoveredProviderConfigInput["api"],
          reasoning: model.reasoning,
          input: model.input,
          cost: model.cost,
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
        })) as NonNullable<DiscoveredProviderConfigInput["models"]>,
      });
    } catch (err) {
      console.error(
        `[discovered-registry] failed to register ${rec.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

// THE ONE PATH. This builds the per-run model registry shared by BOTH surfaces:
//   - DISPATCH: resolveModelWithRegistry (model.ts) resolves a model to run.
//   - DISPLAY:  loadModelCatalog (model-catalog.ts) builds models.list / the
//               picker via this SAME function, then overlays curated display
//               metadata. (It used to build a bare `new ModelRegistry(...)`,
//               which is why custom-discovered providers were invisible.)
// Production models therefore come from exactly two registrations below --
// curated (curated-models.ts) + custom-URL discovered (providers store +
// discovery cache). The explicitly gated player-one-test-harness registration is a
// dev-only fixture on this same registry path. Do NOT add a display-only
// registry or per-provider catalog hook; that fragmentation is what the
// model-system v2 unification removed.
export async function discoverModels(
  credentials: AuthProfilesCredentialStore, // secret-scan-ok: type annotation only
  agentDir: string,
  options: DiscoverModelsOptions = {},
): Promise<DiscoveredModelRegistry> {
  const deferInitialRefresh =
    options.deferInitialRefresh ?? (process.env[DEFER_MODEL_RUNTIME_BOOTSTRAP_ENV] ?? "").trim() === "1";
  // Player One owns the catalogue and API registry. The fixed native set preserves
  // provider auth behavior only; it is not a second source of picker rows.
  // Omitting either injection activates Pi's lazy stock providers/all fallback.
  // Network model refresh stays off, matching the old models.json-only path.
  const [nativeProviders, radiusProviderFactory] = await Promise.all([
    loadPiNativeRuntimeProviders(),
    loadPiRadiusProviderFactory(),
  ]);
  const runtime = await ModelRuntime.create({
    credentials,
    modelsPath: path.join(agentDir, "models.json"),
    allowModelNetwork: false,
    nativeProviders,
    // Radius providers pi builds from models.json refuse pi's refresh too (#14).
    radiusProviderFactory,
    apiProviderResolver: options.apiProviderResolver ?? getApiProvider,
    ...(deferInitialRefresh ? { deferInitialRefresh: true } : {}),
  });
  const registry = new DiscoveredModelRegistry(runtime, credentials);
  // Register the curated providers from the runtime catalogue so curated model
  // ids resolve via registry.find() with no 1p.json row (model-system v2
  // stage 2). Behaviour-neutral while the boot injector still runs -- inline
  // config rows win resolution first. Fail-open inside the helper. google and
  // cloud-ollama register only when a real credential exists (stage 5 gate).
  registerCuratedProviders(registry, resolveCuratedProviderGates(agentDir));
  // Dev-only protocol harness. It is a runtime-owned registration rather than
  // an 1p.json row, and is absent unless its explicit environment gate is
  // enabled. All three shipped wire adapters share one loopback server.
  try {
    registerTestHarnessProvider(registry);
  } catch (err) {
    console.error(`[test-harness] provider registration failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Register custom-URL providers' discovered models from the cache (step 6), so
  // their models resolve even when the config carries no rows for them.
  registerDiscoveredProviders(registry);
  if (deferInitialRefresh) {
    if (typeof runtime.finishBootstrap !== "function") {
      throw new Error("Deferred Pi model bootstrap was requested, but the pinned runtime patch is missing.");
    }
    await runtime.finishBootstrap({ allowNetwork: false });
  }
  // Top up the discovery cache in the background when stale -- never blocks here.
  if (options.refreshProviderDiscovery !== false) {
    maybeRefreshProviderDiscovery();
  }
  return registry;
}

/**
 * pi 0.8x gates AgentSession.prompt on the model's provider being known to the
 * ModelRuntime (hasConfiguredAuth/checkAuth); a stored credential alone is not
 * enough for a provider the runtime has never heard of. Models resolved from
 * inline 1p.json rows or plugin dynamic hooks are exactly that case, so
 * register a minimal provider row before a session runs. Real request auth
 * still flows through auth-profiles into stream options; the inert key only
 * satisfies provider-config validation, mirroring the discovered-provider
 * registration above.
 */
export async function ensureRuntimeAuthForModel(
  registry: DiscoveredModelRegistry,
  model: {
    provider: string;
    id: string;
    name?: string;
    api?: string;
    baseUrl?: string;
    reasoning?: boolean;
    input?: unknown;
    cost?: unknown;
    contextWindow?: number;
    maxTokens?: number;
  },
): Promise<void> {
  const runtime = registry.modelRuntime;
  try {
    if (runtime.hasConfiguredAuth(model.provider)) {
      return;
    }
    if ((await runtime.checkAuth(model.provider)) !== undefined) {
      return;
    }
    runtime.registerProvider(model.provider, {
      baseUrl: model.baseUrl,
      api: (model.api ?? "openai-completions") as DiscoveredProviderConfigInput["api"],
      apiKey: DISCOVERED_REGISTRATION_API_KEY, // secret-scan-ok: inert registration marker
      models: [
        {
          id: model.id,
          name: model.name ?? model.id,
          api: model.api,
          reasoning: model.reasoning ?? false,
          input: model.input ?? ["text"],
          cost: model.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: model.contextWindow ?? 128_000,
          maxTokens: model.maxTokens ?? 8_192, // secret-scan-ok: model row field
        },
      ] as NonNullable<DiscoveredProviderConfigInput["models"]>,
    });
  } catch (err) {
    // Fail-open: a registration problem must not block the run; the provider
    // call itself will surface any real auth failure.
    console.error(
      `[pi-model-discovery] ensureRuntimeAuthForModel(${model.provider}) failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/**
 * Wire pi 0.8x's per-call api-key resolution to the auth-profiles credential
 * store. pi 0.61's agent loop resolved options.apiKey from AuthStorage before
 * every provider call, which is how the runtime keys injected by run/compact
 * (setRuntimeApiKey) reached the wire. 0.8x replaced that with an Agent-level
 * getApiKey callback that createAgentSession leaves unset, so a custom
 * streamFunction chain would otherwise dispatch with no key at all.
 */
export function installRuntimeApiKeyResolver(
  agent: { getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined },
  credentials: AuthProfilesCredentialStore, // secret-scan-ok: type annotation only
): void {
  agent.getApiKey = async (provider: string) => {
    const credential = await credentials.read(provider);
    if (!credential) {
      return undefined;
    }
    return credential.type === "api_key" ? credential.key : credential.access;
  };
}
