import fs from "node:fs";
import path from "node:path";
import * as PiCodingAgent from "@mariozechner/pi-coding-agent";
import type {
  AuthStorage as PiAuthStorage,
  ModelRegistry as PiModelRegistry,
} from "@mariozechner/pi-coding-agent";
import { registerCuratedProviders } from "../catalog/register-curated-providers.js";
import { resolveCredentialLayout } from "../config/credential-paths.js";
import { resolveStateDir } from "../config/paths.js";
import { ensureAuthProfileStore } from "./auth-profiles.js";
import { resolvePiCredentialMapFromStore, type PiCredentialMap } from "./pi-auth-credentials.js";
import { getDiscoveredModels, maybeRefreshProviderDiscovery } from "./providers/discovery-cache.js";
import { readProviders } from "./providers/store.js";

const PiAuthStorageClass = PiCodingAgent.AuthStorage;
const PiModelRegistryClass = PiCodingAgent.ModelRegistry;

export { PiAuthStorageClass as AuthStorage, PiModelRegistryClass as ModelRegistry };

type InMemoryAuthStorageBackendLike = {
  withLock<T>(
    update: (current: string) => {
      result: T;
      next?: string;
    },
  ): T;
};

function createInMemoryAuthStorageBackend(
  initialData: PiCredentialMap,
): InMemoryAuthStorageBackendLike {
  let snapshot = JSON.stringify(initialData, null, 2);
  return {
    withLock<T>(
      update: (current: string) => {
        result: T;
        next?: string;
      },
    ): T {
      const { result, next } = update(snapshot);
      if (typeof next === "string") {
        snapshot = next;
      }
      return result;
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function scrubLegacyStaticAuthJsonEntries(pathname: string): void {
  if (process.env.OPENCLAW_AUTH_STORE_READONLY === "1") {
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

function createAuthStorage(AuthStorageLike: unknown, path: string, creds: PiCredentialMap) {
  const withInMemory = AuthStorageLike as { inMemory?: (data?: unknown) => unknown };
  if (typeof withInMemory.inMemory === "function") {
    return withInMemory.inMemory(creds) as PiAuthStorage;
  }

  const withFromStorage = AuthStorageLike as {
    fromStorage?: (storage: unknown) => unknown;
  };
  if (typeof withFromStorage.fromStorage === "function") {
    const backendCtor = (
      PiCodingAgent as { InMemoryAuthStorageBackend?: new () => InMemoryAuthStorageBackendLike }
    ).InMemoryAuthStorageBackend;
    const backend =
      typeof backendCtor === "function"
        ? new backendCtor()
        : createInMemoryAuthStorageBackend(creds);
    backend.withLock(() => ({
      result: undefined,
      next: JSON.stringify(creds, null, 2),
    }));
    return withFromStorage.fromStorage(backend) as PiAuthStorage;
  }

  const withFactory = AuthStorageLike as { create?: (path: string) => unknown };
  const withRuntimeOverride = (
    typeof withFactory.create === "function"
      ? withFactory.create(path)
      : new (AuthStorageLike as { new (path: string): unknown })(path)
  ) as PiAuthStorage & {
    setRuntimeApiKey?: (provider: string, apiKey: string) => void; // pragma: allowlist secret
  };
  const hasRuntimeApiKeyOverride = typeof withRuntimeOverride.setRuntimeApiKey === "function"; // pragma: allowlist secret
  if (hasRuntimeApiKeyOverride) {
    for (const [provider, credential] of Object.entries(creds)) {
      if (credential.type === "api_key") {
        withRuntimeOverride.setRuntimeApiKey(provider, credential.key);
        continue;
      }
      withRuntimeOverride.setRuntimeApiKey(provider, credential.access);
    }
  }
  return withRuntimeOverride;
}

function resolvePiCredentials(agentDir: string): PiCredentialMap {
  const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
  return resolvePiCredentialMapFromStore(store);
}

const CLOUD_OLLAMA_API_KEY_FILE = "cloud-ollama-api-key";

// The operator's cloud-ollama key, read from the credentials file the scrub
// migrates it into (<state>/credentials/cloud-ollama-api-key) -- NOT from
// openclaw.json. Returns the trimmed key, or undefined when absent (the common
// case: most instances never configured cloud-ollama). Fail-open.
function readCloudOllamaApiKey(): string | undefined {
  try {
    const stateDir = resolveStateDir();
    const file = path.join(
      resolveCredentialLayout({ stateDir }).stateCredentialsDir,
      CLOUD_OLLAMA_API_KEY_FILE,
    );
    const raw = fs.readFileSync(file, "utf8").trim();
    return raw.length > 0 ? raw : undefined;
  } catch {
    return undefined;
  }
}

// Decide which auth-gated curated providers to register (google, cloud-ollama).
// They are registered only when a real credential exists, so resolution is
// behaviour-neutral on instances that never configured them (matching the boot
// injector). google: env key or a google/gemini auth-profile (the store read is
// mtime-cached, so cheap on the per-run dispatch path). cloud-ollama: the key
// from auth-profiles (providers.connect) or, for older tenants, the legacy
// credentials file. Fail-open: any error => fixed providers only.
function resolveCuratedProviderGates(agentDir: string): {
  registerGoogle: boolean;
  registerXai: boolean;
  registerZai: boolean;
  registerMoonshot: boolean;
  registerKimi: boolean;
  cloudOllamaApiKey?: string;
} {
  let registerGoogle = false;
  for (const envVar of ["GEMINI_API_KEY", "GOOGLE_API_KEY"]) {
    if ((process.env[envVar] ?? "").trim().length > 0) {
      registerGoogle = true;
      break;
    }
  }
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
    if (
      !registerKimi &&
      (credentials.kimi || credentials["kimi-code"] || credentials["kimi-coding"])
    ) {
      registerKimi = true;
    }
    const cloudOllamaCredential = credentials["cloud-ollama"]; // secret-scan-ok: credential object read, not a literal secret
    const cloudOllamaKey =
      cloudOllamaCredential?.type === "api_key" ? cloudOllamaCredential.key.trim() : "";
    return {
      registerGoogle,
      registerXai,
      registerZai,
      registerMoonshot,
      registerKimi,
      cloudOllamaApiKey: cloudOllamaKey || readCloudOllamaApiKey(), // secret-scan-ok: value is read from auth storage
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
    cloudOllamaApiKey: readCloudOllamaApiKey(),
  };
}

// Compatibility helpers for pi-coding-agent 0.50+ (discover* helpers removed).
export function discoverAuthStorage(agentDir: string): PiAuthStorage {
  const credentials = resolvePiCredentials(agentDir);
  const authPath = path.join(agentDir, "auth.json");
  scrubLegacyStaticAuthJsonEntries(authPath);
  return createAuthStorage(PiAuthStorageClass, authPath, credentials);
}

// Inert per-provider key for discovered custom-URL providers (model-system v2
// step 6). Like the curated registration, real dispatch auth flows through
// auth-profiles; this only satisfies validateProviderConfig (which requires a
// key for a non-empty models[]). authHeader is never set, so it is not sent.
const DISCOVERED_REGISTRATION_API_KEY = "easy-discovered-registration"; // pragma: allowlist secret

type DiscoveredProviderConfigInput = Parameters<PiModelRegistry["registerProvider"]>[1];

/**
 * Register custom-URL providers' DISCOVERED models into the per-run registry from
 * the stale-while-revalidate cache (model-system v2 step 6). After the connection
 * scrub, a discovery=true provider's models live only in the discovery cache, not
 * the config -- this is how they resolve via registry.find(). Sync (reads the
 * cache + store, no network); a background refresh is kicked separately. Fail-open.
 */
function registerDiscoveredProviders(registry: Pick<PiModelRegistry, "registerProvider">): void {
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
        `[discovered-registry] failed to register ${rec.id}: ${
          err instanceof Error ? err.message : String(err)
        }`,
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
// Models therefore come from exactly two registrations below -- curated
// (curated-models.ts) + custom-URL discovered (providers store + discovery
// cache). Do NOT add a third source, a display-only registry, or a per-provider
// catalog hook; that fragmentation is what the model-system v2 unification removed.
export function discoverModels(authStorage: PiAuthStorage, agentDir: string): PiModelRegistry {
  const registry = new PiModelRegistryClass(authStorage, path.join(agentDir, "models.json"));
  // Register the curated providers from the gateway catalogue so curated model
  // ids resolve via registry.find() with no openclaw.json row (model-system v2
  // stage 2). Behaviour-neutral while the boot injector still runs -- inline
  // config rows win resolution first. Fail-open inside the helper. google and
  // cloud-ollama register only when a real credential exists (stage 5 gate).
  registerCuratedProviders(registry, resolveCuratedProviderGates(agentDir));
  // Register custom-URL providers' discovered models from the cache (step 6), so
  // their models resolve after the connection scrub removes them from config.
  registerDiscoveredProviders(registry);
  // Top up the discovery cache in the background when stale -- never blocks here.
  maybeRefreshProviderDiscovery();
  return registry;
}
