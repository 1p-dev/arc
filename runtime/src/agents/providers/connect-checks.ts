import { normalizeProviderId } from "../model-selection.js";
import { amazonBedrockConnectionProblem } from "./bedrock-connection.js";
import { normalizeCliProxyBaseUrl } from "./cliproxy-wire.js";
import { validateGitHubCopilotCredential } from "./github-copilot-credential-validation.js";
import {
  KimiCredentialValidationError,
  KimiCredentialValidationUnavailableError,
  validateKimiProviderCredential,
} from "./kimi-credential-validation.js";
import { getKnownProvider, officialProviderEndpoints } from "./known-providers.js";
import {
  ProviderCredentialValidationError,
  ProviderCredentialValidationUnavailableError,
} from "./provider-credential-validation.js";
import { fixedOriginUrlKey } from "./sign-in-destination.js";
import { validateTypeSafeProviderCredential } from "./typesafe-credential-validation.js";

/**
 * What a provider checks when it is connected, kept beside each provider's own
 * check so `providers.connect` (gateway/server-methods/providers.ts) asks by
 * provider id and names none. A provider with no entry here is linked as it is.
 */

/** A provider write as `providers.connect` and `providers.upsert` parse it. */
export type ProviderConnectionWrite = Parameters<typeof amazonBedrockConnectionProblem>[0];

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
      return `${known.displayName} connects only over HTTPS to ${known.baseUrl}, not ${JSON.stringify(write.baseUrl)}`;
    }
  }
  return undefined;
}

function cliProxyConnectionProblem(write: ProviderConnectionWrite): string | undefined {
  const id = normalizeProviderId(write.id);
  const type = write.type?.trim().toLowerCase();
  if (id !== "cliproxy" && type !== "cliproxy") {
    return undefined;
  }
  if (write.baseUrl !== undefined && !normalizeCliProxyBaseUrl(write.baseUrl)) {
    return "CLIProxyAPI baseUrl must be an http:// or https:// router address with no embedded credentials";
  }
  return undefined;
}

/** What the provider itself refuses about a write, said for the operator, or undefined when it takes it. */
export function providerConnectionProblem(write: ProviderConnectionWrite): string | undefined {
  return (
    amazonBedrockConnectionProblem(write) ?? fixedOriginConnectionProblem(write) ?? cliProxyConnectionProblem(write)
  );
}

/**
 * Proves a key before it is linked: resolves when the provider takes it, throws when it refuses or cannot be asked.
 * It may answer facts about the account the provider told it, stored as the credential's metadata (GitHub Copilot:
 * whether usage past the plan bills).
 */
export type ProviderCredentialCheck = (params: {
  apiKey: string;
  baseUrl?: string;
}) => Promise<void | { metadata?: Record<string, string> }>;

const CREDENTIAL_CHECKS: Readonly<Record<string, ProviderCredentialCheck>> = {
  // Kimi Code and the Kimi API take keys that are not interchangeable, so a key
  // pasted on the wrong card is caught before it lights up the wrong catalogue.
  kimi: ({ apiKey, baseUrl }) => validateKimiProviderCredential({ provider: "kimi", apiKey, baseUrl }),
  moonshot: ({ apiKey, baseUrl }) => validateKimiProviderCredential({ provider: "moonshot", apiKey, baseUrl }),
  // Judgment-only: no chat model exists for the Test button to probe, so the
  // key is proven here or not linked at all.
  typesafe: ({ apiKey, baseUrl }) => validateTypeSafeProviderCredential({ apiKey, baseUrl }),
  // A GitHub token: Copilot's API takes only some kinds, and whether the plan bills past its allowance is the
  // account's own answer (lane O, 22 Nov 2026).
  "github-copilot": ({ apiKey }) => validateGitHubCopilotCredential({ apiKey }),
};

/** The check a provider runs on a key before `providers.connect` links it, or undefined when it runs none. */
export function providerCredentialCheck(providerId: string): ProviderCredentialCheck | undefined {
  return Object.hasOwn(CREDENTIAL_CHECKS, providerId) ? CREDENTIAL_CHECKS[providerId] : undefined;
}

/**
 * How a provider's credential check failed: `refused` when the provider said no
 * (the customer's to fix), `unavailable` when it could not be asked (nothing is
 * known about the key), undefined for any other error.
 */
export function credentialCheckFailure(error: unknown): "refused" | "unavailable" | undefined {
  if (error instanceof KimiCredentialValidationError || error instanceof ProviderCredentialValidationError) {
    return "refused";
  }
  if (
    error instanceof KimiCredentialValidationUnavailableError ||
    error instanceof ProviderCredentialValidationUnavailableError
  ) {
    return "unavailable";
  }
  return undefined;
}
