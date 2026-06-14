import fs from "node:fs";
import path from "node:path";
import * as PiCodingAgent from "@mariozechner/pi-coding-agent";
import type {
  AuthStorage as PiAuthStorage,
  ModelRegistry as PiModelRegistry,
} from "@mariozechner/pi-coding-agent";
import { registerCuratedProviders } from "../catalog/register-curated-providers.js";
import { resolveStateDir } from "../config/paths.js";
import { ensureAuthProfileStore } from "./auth-profiles.js";
import { resolvePiCredentialMapFromStore, type PiCredentialMap } from "./pi-auth-credentials.js";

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
    const file = path.join(resolveStateDir(), "credentials", CLOUD_OLLAMA_API_KEY_FILE);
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
// from the credentials file (resolved through the authStorage fallback at
// dispatch). Fail-open: any error => fixed providers only.
function resolveCuratedProviderGates(agentDir: string): {
  registerGoogle: boolean;
  cloudOllamaApiKey?: string;
} {
  let registerGoogle = false;
  for (const envVar of ["GEMINI_API_KEY", "GOOGLE_API_KEY"]) {
    if ((process.env[envVar] ?? "").trim().length > 0) {
      registerGoogle = true;
      break;
    }
  }
  try {
    const credentials = resolvePiCredentials(agentDir);
    if (!registerGoogle && credentials.google) {
      registerGoogle = true;
    }
  } catch {
    // fail-open: fall back to the env-only google gate
  }
  return { registerGoogle, cloudOllamaApiKey: readCloudOllamaApiKey() };
}

// Compatibility helpers for pi-coding-agent 0.50+ (discover* helpers removed).
export function discoverAuthStorage(agentDir: string): PiAuthStorage {
  const credentials = resolvePiCredentials(agentDir);
  const authPath = path.join(agentDir, "auth.json");
  scrubLegacyStaticAuthJsonEntries(authPath);
  return createAuthStorage(PiAuthStorageClass, authPath, credentials);
}

export function discoverModels(authStorage: PiAuthStorage, agentDir: string): PiModelRegistry {
  const registry = new PiModelRegistryClass(authStorage, path.join(agentDir, "models.json"));
  // Register the curated providers from the gateway catalogue so curated model
  // ids resolve via registry.find() with no openclaw.json row (model-system v2
  // stage 2). Behaviour-neutral while the boot injector still runs -- inline
  // config rows win resolution first. Fail-open inside the helper. google and
  // cloud-ollama register only when a real credential exists (stage 5 gate).
  registerCuratedProviders(registry, resolveCuratedProviderGates(agentDir));
  return registry;
}
