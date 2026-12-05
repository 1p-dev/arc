import { loadPluginManifestRegistry } from "../../plugins/manifest-registry.js";
import { resolveProviderRuntimePlugin as resolveProviderRuntimePluginRuntime } from "../../plugins/provider-runtime.js";
import type { ProviderPlugin } from "../../plugins/types.js";
import { normalizeProviderId } from "../model-selection.js";
import { validateGitHubCopilotCredential } from "./github-copilot-credential-validation.js";
import { getKnownProvider, officialProviderEndpoints } from "./known-providers.js";
import {
  ProviderCredentialValidationError,
  ProviderCredentialValidationUnavailableError,
} from "./provider-credential-validation.js";
import { fixedOriginUrlKey } from "./sign-in-destination.js";
import { validateTypeSafeProviderCredential } from "./typesafe-credential-validation.js";

/**
 * What a provider checks when it is connected, delegated to provider extension
 * hooks (`validateConnectionWrite` / `validateCredential`) so core keeps only
 * generic fixed-origin enforcement, runtime-native `typesafe`, and deferred
 * `github-copilot` (Slice C2).
 */

/** A provider write as `providers.connect` and `providers.upsert` parse it. */
export type ProviderConnectionWrite = {
  id: string;
  type?: string;
  baseUrl?: string;
  api?: string;
  meta?: Record<string, unknown>;
};

/**
 * Proves a key before it is linked: resolves when the provider takes it, throws when it refuses or cannot be asked.
 * It may answer facts about the account the provider told it, stored as the credential's metadata (GitHub Copilot:
 * whether usage past the plan bills).
 */
export type ProviderCredentialCheck = (params: {
  apiKey: string;
  baseUrl?: string;
}) => Promise<void | { metadata?: Record<string, string> }>;

/**
 * Local type shim matching Step 1's `ProviderPlugin` hook names
 * (`validateConnectionWrite?` / `validateCredential?`) so this module compiles
 * cleanly ahead of Step 1 merging to `main`.
 */
type ProviderConnectCheckHooks = {
  validateConnectionWrite?: (write: ProviderConnectionWrite) => string | undefined;
  validateCredential?: ProviderCredentialCheck;
};

const defaultConnectCheckDeps = {
  resolveProviderRuntimePlugin: resolveProviderRuntimePluginRuntime,
};

const connectCheckDeps = {
  ...defaultConnectCheckDeps,
};

export const __testing = {
  setResolveProviderPluginForTest(
    resolver: typeof defaultConnectCheckDeps.resolveProviderRuntimePlugin | undefined,
  ): void {
    connectCheckDeps.resolveProviderRuntimePlugin =
      resolver ?? defaultConnectCheckDeps.resolveProviderRuntimePlugin;
  },
  resetDepsForTest(): void {
    connectCheckDeps.resolveProviderRuntimePlugin =
      defaultConnectCheckDeps.resolveProviderRuntimePlugin;
  },
};

/**
 * Bundled plugin ids that currently ship `validateConnectionWrite` or
 * `validateCredential` hooks. Used alongside the manifest `providerConnectChecks`
 * flag (landing in Step 1) so connection writes for unrelated bundled providers
 * (e.g. `ollama`, `openai`) never jiti-load their plugin entrypoints.
 */
const BUNDLED_CONNECT_CHECK_PLUGIN_IDS = new Set([
  "amazon-bedrock",
  "cliproxy",
  "kimi-coding",
  "moonshot",
]);

function mayHaveConnectCheckHook(normalizedProvider: string): boolean {
  if (
    connectCheckDeps.resolveProviderRuntimePlugin !==
    defaultConnectCheckDeps.resolveProviderRuntimePlugin
  ) {
    return true;
  }
  const registry = loadPluginManifestRegistry({});
  let matchedBundled = false;
  for (const plugin of registry.plugins) {
    const ownsProvider =
      plugin.providers.some((id) => normalizeProviderId(id) === normalizedProvider) ||
      Object.keys(plugin.providerLabels ?? {}).some(
        (id) => normalizeProviderId(id) === normalizedProvider,
      );
    if (!ownsProvider) {
      continue;
    }
    if (plugin.origin !== "bundled") {
      return true;
    }
    matchedBundled = true;
    if (
      (plugin as { providerConnectChecks?: boolean }).providerConnectChecks === true ||
      BUNDLED_CONNECT_CHECK_PLUGIN_IDS.has(plugin.id)
    ) {
      return true;
    }
  }
  return !matchedBundled;
}

function resolveConnectCheckHooks(
  provider: string,
): (ProviderPlugin & ProviderConnectCheckHooks) | undefined {
  const normalized = normalizeProviderId(provider);
  if (
    !normalized ||
    normalized === "__proto__" ||
    normalized === "constructor" ||
    normalized === "prototype"
  ) {
    return undefined;
  }
  if (!mayHaveConnectCheckHook(normalized)) {
    return undefined;
  }
  return connectCheckDeps.resolveProviderRuntimePlugin({ provider: normalized }) as
    | (ProviderPlugin & ProviderConnectCheckHooks)
    | undefined;
}

const META_ENDPOINT_KEYS = ["baseUrl", "api", "endpoint"] as const;

function fixedOriginConnectionProblem(write: ProviderConnectionWrite): string | undefined {
  const known = getKnownProvider(normalizeProviderId(write.id));
  if (!known?.fixedOrigin) {
    return undefined;
  }
  if (write.type !== undefined && write.type !== known.type) {
    return `${known.displayName} connects as type ${JSON.stringify(known.type)}, not ${JSON.stringify(write.type)}`;
  }
  const metaEndpointKey = META_ENDPOINT_KEYS.find((key) => write.meta && key in write.meta);
  if (metaEndpointKey) {
    return `${known.displayName} takes its endpoint from its approved service, not from meta.${metaEndpointKey}`;
  }
  const allowedApis = new Set(
    [known.api, ...Object.keys(known.baseUrlByApi ?? {}), ...(known.otherApis ?? [])].filter(
      (api): api is string => Boolean(api),
    ),
  );
  if (write.api !== undefined && allowedApis.size > 0 && !allowedApis.has(write.api)) {
    return `${known.displayName} connects over its own APIs only, not ${JSON.stringify(write.api)}`;
  }
  if (write.baseUrl !== undefined) {
    const allowed = new Set(
      officialProviderEndpoints(known.id)
        .map((url) => fixedOriginUrlKey(url))
        .filter((entry): entry is string => entry !== undefined),
    );
    const candidate = fixedOriginUrlKey(write.baseUrl.trim());
    if (!candidate || !allowed.has(candidate)) {
      return `${known.displayName} connects only over HTTPS to ${known.baseUrl}, not ${JSON.stringify(write.baseUrl)}`;
    }
  }
  return undefined;
}

function extensionConnectionProblem(write: ProviderConnectionWrite): string | undefined {
  const id = normalizeProviderId(write.id);
  const type = write.type ? normalizeProviderId(write.type) : undefined;
  const candidates = type && type !== id ? [id, type] : [id];
  for (const candidate of candidates) {
    const problem = resolveConnectCheckHooks(candidate)?.validateConnectionWrite?.(write);
    if (problem) {
      return problem;
    }
  }
  return undefined;
}

/** What the provider itself refuses about a write, said for the operator, or undefined when it takes it. */
export function providerConnectionProblem(write: ProviderConnectionWrite): string | undefined {
  return extensionConnectionProblem(write) ?? fixedOriginConnectionProblem(write);
}

const CORE_CREDENTIAL_CHECKS: Readonly<Record<string, ProviderCredentialCheck>> = {
  // Runtime-native judgment-only provider (no plugin): no chat model exists for
  // the Test button to probe, so the key is proven here or not linked at all.
  typesafe: ({ apiKey, baseUrl }) => validateTypeSafeProviderCredential({ apiKey, baseUrl }),
  // Deferred Slice C2 (GitHub Copilot deep untangle): kept intact until follow-up.
  "github-copilot": ({ apiKey }) => validateGitHubCopilotCredential({ apiKey }),
};

/** The check a provider runs on a key before `providers.connect` links it, or undefined when it runs none. */
export function providerCredentialCheck(providerId: string): ProviderCredentialCheck | undefined {
  if (!providerId) {
    return undefined;
  }
  if (Object.hasOwn(CORE_CREDENTIAL_CHECKS, providerId)) {
    return CORE_CREDENTIAL_CHECKS[providerId];
  }
  // Exact canonical id match only (rejects unnormalized aliases/casing and Object.prototype keys).
  if (providerId !== normalizeProviderId(providerId)) {
    return undefined;
  }
  const hooks = resolveConnectCheckHooks(providerId);
  if (!hooks?.validateCredential || normalizeProviderId(hooks.id) !== providerId) {
    return undefined;
  }
  return hooks.validateCredential;
}

const REFUSED_ERROR_NAMES = new Set([
  "ProviderCredentialValidationError",
  "KimiCredentialValidationError",
]);
const UNAVAILABLE_ERROR_NAMES = new Set([
  "ProviderCredentialValidationUnavailableError",
  "KimiCredentialValidationUnavailableError",
]);

/**
 * How a provider's credential check failed: `refused` when the provider said no
 * (the customer's to fix), `unavailable` when it could not be asked (nothing is
 * known about the key), undefined for any other error.
 */
export function credentialCheckFailure(error: unknown): "refused" | "unavailable" | undefined {
  if (error instanceof ProviderCredentialValidationError) {
    return "refused";
  }
  if (error instanceof ProviderCredentialValidationUnavailableError) {
    return "unavailable";
  }
  if (error instanceof Error) {
    if (REFUSED_ERROR_NAMES.has(error.name)) {
      return "refused";
    }
    if (UNAVAILABLE_ERROR_NAMES.has(error.name)) {
      return "unavailable";
    }
  }
  return undefined;
}
