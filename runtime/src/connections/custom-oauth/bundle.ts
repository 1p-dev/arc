import { secretValue } from "../byo-oauth/bundle.js";
import { optionalEmail } from "../google-workspace-config.js";
import {
  CUSTOM_OAUTH_ADAPTER_ID,
  normalizeCustomOAuthConfig,
  normalizeCustomOAuthScopes,
  type CustomOAuthConfig,
} from "./config.js";

/**
 * Encrypted Vault bundle and owner-captured client material codecs for custom OAuth.
 *
 * All endpoints, pinned hosts (`apiHost`, `tokenHost`, `revocationHost`), path prefixes,
 * scopes, and access level live inside the owner-captured Vault item BEFORE start and inside
 * the encrypted `oauth-bundle` AFTER callback — never supplied as agent options.
 */

const BUNDLE_VERSION = 1 as const;

export type CustomOAuthBundle = CustomOAuthConfig & {
  version: typeof BUNDLE_VERSION;
  provider: typeof CUSTOM_OAUTH_ADAPTER_ID;
  clientId: string; // secret-scan-ok: type definition only
  clientSecret: string; // secret-scan-ok: type definition only
  refreshToken: string; // secret-scan-ok: type definition only
  grantedScopes?: string[];
  accountEmail?: string;
};

export type CustomOAuthCapturedClient = {
  clientId: string; // secret-scan-ok: type definition only
  clientSecret: string; // secret-scan-ok: type definition only
  config: CustomOAuthConfig;
};

const BUNDLE_KEYS = new Set([
  "version",
  "provider",
  "name",
  "clientId",
  "clientSecret",
  "refreshToken",
  "authorizeUrl",
  "tokenUrl",
  "tokenHost",
  "revocationUrl",
  "revocationHost",
  "issuer",
  "clientAuthMethod",
  "extraAuthorizeParams",
  "requestedScopes",
  "grantedScopes",
  "apiHost",
  "apiPathPrefixes",
  "access",
  "accountEmail",
]);

const CAPTURED_KEYS = new Set(["clientId", "clientSecret", "config"]);

function parseJsonObject(material: Uint8Array, onInvalid: () => Error): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(material).toString("utf8")) as unknown;
  } catch {
    throw onInvalid();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw onInvalid();
  }
  return parsed as Record<string, unknown>;
}

/**
 * Recognizes any Vault material shaped like a connected custom-OAuth bundle so the
 * broker material projector always intercepts it and never falls through to raw bytes.
 */
export function isCustomOAuthBundle(material: Uint8Array): boolean {
  let record: unknown;
  try {
    record = JSON.parse(Buffer.from(material).toString("utf8"));
  } catch {
    return false;
  }
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return false;
  }
  const { provider, clientSecret, refreshToken } = record as Record<string, unknown>;
  return provider === CUSTOM_OAUTH_ADAPTER_ID && typeof clientSecret === "string" && typeof refreshToken === "string";
}

export function parseCustomOAuthBundle(material: Uint8Array): CustomOAuthBundle {
  const invalid = () => new Error("Custom OAuth bundle is invalid");
  const record = parseJsonObject(material, invalid);
  if (Object.keys(record).some((key) => !BUNDLE_KEYS.has(key))) {
    throw invalid();
  }
  if (record.version !== BUNDLE_VERSION || record.provider !== CUSTOM_OAUTH_ADAPTER_ID) {
    throw invalid();
  }
  const clientId = secretValue(record.clientId); // secret-scan-ok: parsed Vault material
  const clientSecret = secretValue(record.clientSecret); // secret-scan-ok: parsed Vault material
  const refreshToken = secretValue(record.refreshToken); // secret-scan-ok: parsed Vault material
  if (!clientId || !clientSecret || !refreshToken) {
    throw invalid();
  }
  let config: CustomOAuthConfig;
  try {
    config = normalizeCustomOAuthConfig(record);
  } catch {
    throw invalid();
  }
  let grantedScopes: string[] | undefined;
  if (record.grantedScopes !== undefined) {
    try {
      grantedScopes = normalizeCustomOAuthScopes(record.grantedScopes);
    } catch {
      throw invalid();
    }
  }
  const accountEmail = optionalEmail(record.accountEmail);
  if (record.accountEmail !== undefined && !accountEmail) {
    throw invalid();
  }
  return {
    version: BUNDLE_VERSION,
    provider: CUSTOM_OAUTH_ADAPTER_ID,
    clientId,
    clientSecret,
    refreshToken,
    ...config,
    ...(grantedScopes ? { grantedScopes } : {}),
    ...(accountEmail ? { accountEmail } : {}),
  };
}

export function serializeCustomOAuthBundle(input: Omit<CustomOAuthBundle, "version" | "provider">): Buffer {
  const normalized = parseCustomOAuthBundle(
    Buffer.from(
      JSON.stringify({
        ...input,
        version: BUNDLE_VERSION,
        provider: CUSTOM_OAUTH_ADAPTER_ID,
      }),
      "utf8",
    ),
  );
  return Buffer.from(JSON.stringify(normalized), "utf8");
}

/**
 * Extracts `{ clientId?, clientSecret? }` from a raw OAuth client secret or JSON file
 * (bare secret, `{ client_id, client_secret }`, `{ clientId, clientSecret }`, or Google
 * `{ web: { client_id, client_secret } }` / `{ installed: { client_id, client_secret } }`).
 * Used when the owner binds an existing `user-prompt` Vault client item on the Connections page.
 */
export function extractOAuthClientPair(
  material: Uint8Array,
  clientIdFallback?: string,
): { clientId: string; clientSecret: string } {
  const invalid = () => new Error("Vault item does not contain valid OAuth client credentials.");
  const text = Buffer.from(material).toString("utf8");
  let extractedId: string | undefined;
  let extractedSecret: string | undefined;

  if (text.trimStart().startsWith("{")) {
    const record = parseJsonObject(material, invalid);
    const directId = secretValue(record.clientId ?? record.client_id); // secret-scan-ok: parsed Vault material
    const directSecret = secretValue(record.clientSecret ?? record.client_secret); // secret-scan-ok: parsed Vault material
    if (directId || directSecret) {
      extractedId = directId;
      extractedSecret = directSecret;
    } else {
      for (const wrapperKey of ["web", "installed"] as const) {
        const wrapped = record[wrapperKey];
        if (wrapped && typeof wrapped === "object" && !Array.isArray(wrapped)) {
          const inner = wrapped as Record<string, unknown>;
          const id = secretValue(inner.client_id ?? inner.clientId); // secret-scan-ok: parsed Vault material
          const secret = secretValue(inner.client_secret ?? inner.clientSecret); // secret-scan-ok: parsed Vault material
          if (id || secret) {
            extractedId = id;
            extractedSecret = secret;
            break;
          }
        }
      }
    }
  } else {
    extractedSecret = secretValue(text); // secret-scan-ok: captured plain-text client secret
  }

  if (!extractedSecret) {
    throw invalid();
  }
  const clientId = clientIdFallback?.trim() || extractedId;
  if (!clientId) {
    throw new Error("Client ID is required (enter it directly or select a client JSON containing client_id).");
  }
  return {
    clientId,
    clientSecret: extractedSecret, // secret-scan-ok: trusted in-memory client material
  };
}

/**
 * Parses an owner-captured custom-OAuth client Vault item (`{ clientId, clientSecret, config }`).
 * Every endpoint, host, prefix, scope, and access level MUST be present inside the Vault item;
 * bare secrets without owner-captured endpoints are rejected at `start`.
 */
export function parseCustomOAuthCapturedClient(material: Uint8Array): CustomOAuthCapturedClient {
  const invalid = () =>
    new Error(
      "Custom OAuth client item must be captured with its endpoints, scopes, and access level on the Connections page.",
    );
  const record = parseJsonObject(material, invalid);
  if (Object.keys(record).some((key) => !CAPTURED_KEYS.has(key))) {
    throw invalid();
  }
  const clientId = secretValue(record.clientId); // secret-scan-ok: parsed Vault material
  const clientSecret = secretValue(record.clientSecret); // secret-scan-ok: parsed Vault material
  if (
    !clientId ||
    !clientSecret ||
    !record.config ||
    typeof record.config !== "object" ||
    Array.isArray(record.config)
  ) {
    throw invalid();
  }
  const config = normalizeCustomOAuthConfig(record.config as Record<string, unknown>);
  return {
    clientId,
    clientSecret,
    config,
  };
}

export function serializeCustomOAuthCapturedClient(input: CustomOAuthCapturedClient): Buffer {
  const normalizedConfig = normalizeCustomOAuthConfig(input.config as unknown as Record<string, unknown>);
  const clientId = secretValue(input.clientId); // secret-scan-ok: retained tenant client material
  const clientSecret = secretValue(input.clientSecret); // secret-scan-ok: retained tenant client material
  if (!clientId || !clientSecret) {
    throw new Error("Custom OAuth client ID and secret are required.");
  }
  return Buffer.from(
    JSON.stringify({
      clientId,
      clientSecret,
      config: normalizedConfig,
    }),
    "utf8",
  );
}
