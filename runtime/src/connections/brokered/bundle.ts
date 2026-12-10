import type { ConnectionClientAdapterId, ConnectionClientCapability } from "../../plugins/types.js";
import { optionalEmail, optionalText } from "../google-workspace-config.js";

/**
 * Durable Vault `oauth-bundle` payload for a connection backed by an operator-registered
 * managed OAuth client ("brokered"). The serialized `sealedRefreshToken` field holds the
 * client's opaque sealed credential blob (named so Vault's tool-result masker redacts it
 * automatically) and is never inspected, logged, or returned outside the runtime.
 */

export const BROKERED_BUNDLE_VERSION = 1 as const;
export const BROKERED_BUNDLE_KIND = "brokered" as const;
export const BROKERED_CLIENT_TAG = "brokered-client";
export const BROKERED_PENDING_TAG = "brokered-pending";

const MAX_OPAQUE_BLOB_LENGTH = 64 * 1_024;
const CLIENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;

export const BROKERED_ADAPTER_IDS: readonly ConnectionClientAdapterId[] = [
  "google-workspace",
  "microsoft-365",
  "onedrive",
  "dropbox",
] as const;

const BROKERED_ADAPTER_SET: ReadonlySet<string> = new Set<string>(BROKERED_ADAPTER_IDS);

export const BROKERED_CAPABILITIES: readonly ConnectionClientCapability[] = [
  "email.send",
  "calendar",
  "drive.picked",
  "storage",
] as const;

const BROKERED_CAPABILITY_SET: ReadonlySet<string> = new Set<string>(BROKERED_CAPABILITIES);

const ALLOWED_KEYS = new Set([
  "version",
  "kind",
  "provider",
  "clientId",
  "sealedRefreshToken",
  "scopes",
  "capabilities",
  "accountEmail",
  "accountId",
]);

export type BrokeredConnectionBundleInput = {
  provider: ConnectionClientAdapterId;
  clientId: string;
  connection: string; // secret-scan-ok: opaque sealed credential blob
  scopes: string[];
  capabilities: ConnectionClientCapability[];
  accountEmail?: string;
  accountId?: string;
};

export type BrokeredConnectionBundle = BrokeredConnectionBundleInput & {
  version: typeof BROKERED_BUNDLE_VERSION;
  kind: typeof BROKERED_BUNDLE_KIND;
};

export function isBrokeredAdapterId(value: string): value is ConnectionClientAdapterId {
  return BROKERED_ADAPTER_SET.has(value);
}

export function isBrokeredCapability(value: string): value is ConnectionClientCapability {
  return BROKERED_CAPABILITY_SET.has(value);
}

export function normalizeOpaqueBlob(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim();
  // oxlint-disable-next-line no-control-regex -- reject NUL and line breaks in opaque blobs.
  if (!normalized || normalized.length > MAX_OPAQUE_BLOB_LENGTH || /[\r\n\0]/u.test(normalized)) {
    return undefined;
  }
  return normalized;
}

export function normalizeBrokeredScopes(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > 128) {
    return undefined;
  }
  const scopes = value.map((entry) => (typeof entry === "string" ? entry.trim() : ""));
  // oxlint-disable-next-line no-control-regex -- reject whitespace/NUL inside a scope string.
  if (scopes.some((scope) => !scope || scope.length > 2_048 || /[\s\0]/u.test(scope))) {
    return undefined;
  }
  return [...new Set(scopes)].toSorted();
}

export function normalizeBrokeredCapabilities(value: unknown): ConnectionClientCapability[] | undefined {
  if (!Array.isArray(value) || value.length > 32) {
    return undefined;
  }
  const result: ConnectionClientCapability[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const cap = typeof raw === "string" ? raw.trim() : "";
    if (!isBrokeredCapability(cap)) {
      return undefined;
    }
    if (!seen.has(cap)) {
      seen.add(cap);
      result.push(cap);
    }
  }
  return result.toSorted();
}

function parseRawObject(material: Uint8Array): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(material).toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }
  return parsed as Record<string, unknown>;
}

/** Fast structural discriminator so adapters and projectors can distinguish brokered bundles from own-app bundles. */
export function isBrokeredConnectionBundle(material: Uint8Array): boolean {
  const record = parseRawObject(material);
  return record?.kind === BROKERED_BUNDLE_KIND;
}

/** The adapter id of anything shaped like a brokered bundle, without vouching for the rest of it. */
export function brokeredBundleProvider(material: Uint8Array): ConnectionClientAdapterId | undefined {
  const record = parseRawObject(material);
  if (
    !record ||
    record.kind !== BROKERED_BUNDLE_KIND ||
    typeof record.provider !== "string" ||
    !isBrokeredAdapterId(record.provider) ||
    typeof record.sealedRefreshToken !== "string" ||
    typeof record.clientId !== "string"
  ) {
    return undefined;
  }
  return record.provider;
}

export function parseBrokeredConnectionBundle(
  material: Uint8Array,
  expectedProvider?: ConnectionClientAdapterId,
): BrokeredConnectionBundle {
  const invalid = () => new Error("Brokered connection bundle is invalid");
  const record = parseRawObject(material);
  if (!record || Object.keys(record).some((key) => !ALLOWED_KEYS.has(key))) {
    throw invalid();
  }
  const provider = typeof record.provider === "string" ? record.provider : "";
  const clientId = typeof record.clientId === "string" ? record.clientId.trim().toLowerCase() : "";
  const connection = normalizeOpaqueBlob(record.sealedRefreshToken); // secret-scan-ok
  const scopes = normalizeBrokeredScopes(record.scopes);
  const capabilities = normalizeBrokeredCapabilities(record.capabilities);
  const accountEmail = optionalEmail(record.accountEmail);
  const accountId = optionalText(record.accountId, 256);

  if (
    record.version !== BROKERED_BUNDLE_VERSION ||
    record.kind !== BROKERED_BUNDLE_KIND ||
    !isBrokeredAdapterId(provider) ||
    (expectedProvider !== undefined && provider !== expectedProvider) ||
    !CLIENT_ID_PATTERN.test(clientId) ||
    !connection ||
    !scopes ||
    !capabilities ||
    (record.accountEmail !== undefined && !accountEmail) ||
    (record.accountId !== undefined && !accountId)
  ) {
    throw invalid();
  }

  return {
    version: BROKERED_BUNDLE_VERSION,
    kind: BROKERED_BUNDLE_KIND,
    provider,
    clientId,
    connection,
    scopes,
    capabilities,
    ...(accountEmail ? { accountEmail } : {}),
    ...(accountId ? { accountId } : {}),
  };
}

export function serializeBrokeredConnectionBundle(input: BrokeredConnectionBundleInput): Buffer {
  const clientId = typeof input.clientId === "string" ? input.clientId.trim().toLowerCase() : "";
  const connection = normalizeOpaqueBlob(input.connection); // secret-scan-ok
  const scopes = normalizeBrokeredScopes(input.scopes);
  const capabilities = normalizeBrokeredCapabilities(input.capabilities);
  const accountEmail = optionalEmail(input.accountEmail);
  const accountId = optionalText(input.accountId, 256);

  if (
    !isBrokeredAdapterId(input.provider) ||
    !CLIENT_ID_PATTERN.test(clientId) ||
    !connection ||
    !scopes ||
    !capabilities ||
    (input.accountEmail !== undefined && !accountEmail) ||
    (input.accountId !== undefined && !accountId)
  ) {
    throw new Error("Brokered connection material is incomplete");
  }

  const serialized = {
    version: BROKERED_BUNDLE_VERSION,
    kind: BROKERED_BUNDLE_KIND,
    provider: input.provider,
    clientId,
    sealedRefreshToken: connection, // secret-scan-ok: opaque sealed credential blob masked by Vault
    scopes,
    capabilities,
    ...(accountEmail ? { accountEmail } : {}),
    ...(accountId ? { accountId } : {}),
  };
  return Buffer.from(JSON.stringify(serialized), "utf8");
}
