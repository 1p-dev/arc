import { optionalEmail, optionalText } from "../google-workspace-config.js";
import type { ByoOAuthBundle, ByoOAuthClient } from "./types.js";

/**
 * The durable `oauth-bundle` a connected item holds, and the client material a
 * captured item holds before it connects (and again after a disconnect). Both
 * parse strictly: an unknown key or a malformed value is a corrupt item, never
 * something to carry forward.
 */

const BUNDLE_VERSION = 1;
const MAX_SECRET_LENGTH = 32 * 1_024;
const BUNDLE_KEYS = new Set([
  "version",
  "provider",
  "clientId",
  "clientSecret",
  "refreshToken",
  "scopes",
  "accountEmail",
  "options",
]);
const CLIENT_KEYS = new Set(["clientId", "clientSecret", "options"]);

export function secretValue(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  // A pasted value keeps its surrounding whitespace; a NUL or newline inside it is what this rejects.
  const normalized = value.trim();
  // oxlint-disable-next-line no-control-regex -- see above.
  if (!normalized || normalized.length > MAX_SECRET_LENGTH || /[\r\n\0]/u.test(normalized)) {
    return undefined;
  }
  return normalized;
}

export function normalizeScopes(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > 64) {
    return undefined;
  }
  const scopes = value.map((scope) => (typeof scope === "string" ? scope.trim() : ""));
  // oxlint-disable-next-line no-control-regex -- a NUL inside a scope is what this rejects.
  if (scopes.some((scope) => !scope || scope.length > 2_048 || /[\s\0]/u.test(scope))) {
    return undefined;
  }
  return [...new Set(scopes)].toSorted();
}

function normalizeOptions(value: unknown): Record<string, string> | undefined {
  if (value === undefined) {
    return {};
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 8) {
    return undefined;
  }
  const options: Record<string, string> = {};
  for (const [key, raw] of entries) {
    const text = optionalText(raw, 255);
    if (!/^[a-zA-Z][a-zA-Z0-9]{0,31}$/u.test(key) || !text) {
      return undefined;
    }
    options[key] = text;
  }
  return options;
}

function parseRecord(material: Uint8Array, invalid: () => Error): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(material).toString("utf8")) as unknown;
  } catch {
    throw invalid();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw invalid();
  }
  return parsed as Record<string, unknown>;
}

/** The provider of anything shaped like a connected bundle, without vouching for the rest of it. */
export function byoBundleProvider(material: Uint8Array): string | undefined {
  let record: unknown;
  try {
    record = JSON.parse(Buffer.from(material).toString("utf8"));
  } catch {
    return undefined;
  }
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return undefined;
  }
  const { provider, clientSecret, refreshToken } = record as Record<string, unknown>;
  return typeof provider === "string" && typeof clientSecret === "string" && typeof refreshToken === "string"
    ? provider
    : undefined;
}

export function parseByoOAuthBundle(material: Uint8Array, provider: string): ByoOAuthBundle {
  const invalid = () => new Error("OAuth bundle is invalid");
  const record = parseRecord(material, invalid);
  if (Object.keys(record).some((key) => !BUNDLE_KEYS.has(key))) {
    throw invalid();
  }
  const clientId = secretValue(record.clientId); // secret-scan-ok
  const clientSecret = secretValue(record.clientSecret); // secret-scan-ok
  const refreshToken = secretValue(record.refreshToken); // secret-scan-ok
  const scopes = normalizeScopes(record.scopes);
  const options = normalizeOptions(record.options);
  const accountEmail = optionalEmail(record.accountEmail);
  if (
    record.version !== BUNDLE_VERSION ||
    record.provider !== provider ||
    !clientId ||
    !clientSecret ||
    !refreshToken ||
    !scopes ||
    !options ||
    (record.accountEmail !== undefined && !accountEmail)
  ) {
    throw invalid();
  }
  return {
    version: BUNDLE_VERSION,
    provider,
    clientId,
    clientSecret,
    refreshToken,
    scopes,
    ...(accountEmail ? { accountEmail } : {}),
    options,
  };
}

export function serializeByoOAuthBundle(input: Omit<ByoOAuthBundle, "version">): Buffer {
  const bundle = parseByoOAuthBundle(
    Buffer.from(JSON.stringify({ ...input, version: BUNDLE_VERSION }), "utf8"),
    input.provider,
  );
  return Buffer.from(JSON.stringify(bundle), "utf8");
}

/**
 * The client a captured item holds: the bare client secret the user pasted, or
 * the JSON a disconnect wrote back. The setup options supply what the material
 * lacks and win where both name it.
 */
export function parseByoClientMaterial(input: {
  material: Uint8Array;
  options: { clientId?: string; clientOptions: Record<string, string> };
  label: string;
}): ByoOAuthClient {
  const invalid = () => new Error(`${input.label} client material is invalid`);
  const text = Buffer.from(input.material).toString("utf8");
  let stored: { clientId?: string; clientSecret?: string; options: Record<string, string> };
  if (text.trimStart().startsWith("{")) {
    const record = parseRecord(input.material, invalid);
    if (Object.keys(record).some((key) => !CLIENT_KEYS.has(key))) {
      throw invalid();
    }
    const options = normalizeOptions(record.options);
    if (!options) {
      throw invalid();
    }
    stored = { clientId: secretValue(record.clientId), clientSecret: secretValue(record.clientSecret), options }; // secret-scan-ok: trusted in-process projection, no literal secret
  } else {
    stored = { clientSecret: secretValue(text), options: {} }; // secret-scan-ok: captured secure-form value
  }
  if (!stored.clientSecret) {
    throw invalid();
  }
  const clientId = input.options.clientId ?? stored.clientId;
  if (!clientId) {
    throw new Error(`clientId is required: the ${input.label} app's client ID`);
  }
  return {
    clientId,
    clientSecret: stored.clientSecret, // secret-scan-ok: in-memory client
    options: { ...stored.options, ...input.options.clientOptions },
  };
}

export function serializeByoClientMaterial(client: ByoOAuthClient): Buffer {
  return Buffer.from(
    JSON.stringify({
      clientId: client.clientId,
      clientSecret: client.clientSecret, // secret-scan-ok: retained tenant client
      options: client.options,
    }),
    "utf8",
  );
}
