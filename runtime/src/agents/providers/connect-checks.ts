import {
  resolveProviderRuntimePlugin as resolveProviderRuntimePluginRuntime,
  validateProviderConnectionWriteWithPlugin,
} from "../../plugins/provider-runtime.js";
import {
  isManagedAccountsProvider,
  managedAccountsRefusalMessage,
  resolveConnectChecksPluginScope,
} from "../../plugins/providers.js";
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
    connectCheckDeps.resolveProviderRuntimePlugin = resolver ?? defaultConnectCheckDeps.resolveProviderRuntimePlugin;
  },
  resetDepsForTest(): void {
    connectCheckDeps.resolveProviderRuntimePlugin = defaultConnectCheckDeps.resolveProviderRuntimePlugin;
  },
};

function isUsingDefaultPluginResolver(): boolean {
  return connectCheckDeps.resolveProviderRuntimePlugin === defaultConnectCheckDeps.resolveProviderRuntimePlugin;
}

function resolveConnectCheckPlugin(provider: string): ProviderPlugin | undefined {
  const normalized = normalizeProviderId(provider);
  if (!normalized || normalized === "__proto__" || normalized === "constructor" || normalized === "prototype") {
    return undefined;
  }
  if (isUsingDefaultPluginResolver()) {
    const scope = resolveConnectChecksPluginScope({ provider: normalized });
    if (!scope || scope.pluginIds.length === 0) {
      return undefined;
    }
  }
  return connectCheckDeps.resolveProviderRuntimePlugin({ provider: normalized });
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
    [known.api, ...Object.keys(known.baseUrlByApi ?? {}), ...(known.otherApis ?? [])].filter((api): api is string =>
      Boolean(api),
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
      const approvedLabel =
        known.approvedOrigins && known.approvedOrigins.length > 1
          ? `its approved endpoints (${known.approvedOrigins.join(", ")})`
          : known.baseUrl;
      return `${known.displayName} connects only over HTTPS to ${approvedLabel}, not ${JSON.stringify(write.baseUrl)}`;
    }
  }
  return undefined;
}

function extensionConnectionProblem(write: ProviderConnectionWrite): string | undefined {
  const id = normalizeProviderId(write.id);
  const type = write.type ? normalizeProviderId(write.type) : undefined;
  const candidates = type && type !== id ? [id, type] : [id];
  for (const candidate of candidates) {
    if (!candidate || candidate === "__proto__" || candidate === "constructor" || candidate === "prototype") {
      continue;
    }
    const problem = isUsingDefaultPluginResolver()
      ? validateProviderConnectionWriteWithPlugin({ provider: candidate, write })
      : (resolveConnectCheckPlugin(candidate)?.validateConnectionWrite?.(write) ?? undefined);
    if (problem) {
      return problem;
    }
  }
  return undefined;
}

/**
 * A write naming a provider whose accounts only its own service makes (its manifest's `providerAccounts.managed`, such
 * as Player One Trial's), by id or by type: refused whoever asks, since its own service writes through its own store
 * calls and never through a connection write.
 */
export function managedAccountsConnectionProblem(write: { id: string; type?: string }): string | undefined {
  for (const candidate of [write.id, write.type]) {
    if (candidate && isManagedAccountsProvider({ provider: candidate })) {
      const label = getKnownProvider(normalizeProviderId(candidate))?.displayName ?? candidate.trim();
      return managedAccountsRefusalMessage(label);
    }
  }
  return undefined;
}

/** What the provider itself refuses about a write, said for the operator, or undefined when it takes it. */
export function providerConnectionProblem(write: ProviderConnectionWrite): string | undefined {
  return managedAccountsConnectionProblem(write) ?? providerEditProblem(write);
}

/**
 * What the provider refuses about an edit of a row that is already a managed provider's (its own service made it):
 * the operator's toggles stay open, behind the same fixed-origin and extension checks as any write, while nothing
 * moves it to another type. Asked only by `providers.set`, after it read the existing row itself.
 */
export function managedRowEditProblem(write: ProviderConnectionWrite): string | undefined {
  if (write.type !== undefined && !isManagedAccountsProvider({ provider: write.type })) {
    return managedAccountsConnectionProblem({ id: write.id }) ?? "A managed provider's row keeps its type.";
  }
  return providerEditProblem(write);
}

function providerEditProblem(write: ProviderConnectionWrite): string | undefined {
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
  const plugin = resolveConnectCheckPlugin(providerId);
  if (!plugin?.validateCredential || normalizeProviderId(plugin.id) !== providerId) {
    return undefined;
  }
  return plugin.validateCredential;
}

const REFUSED_ERROR_NAMES = new Set(["ProviderCredentialValidationError", "KimiCredentialValidationError"]);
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
