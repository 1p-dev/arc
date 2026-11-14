import type { VaultItemKind } from "./types.js";

/**
 * Which of a vault item's stored values the tool-result mask
 * (`agents/tool-result-mask/`) may take out of what a tool prints.
 *
 * The mask matches EXACT values only, so the question here is which stored
 * strings are secrets, never what a secret looks like. A certificate is public,
 * so it is never masked. A JSON bundle (OAuth, a credential bundle) holds
 * non-secret fields next to its secrets, such as a provider, a username, an
 * account id or an expiry; only its secret-named string fields count, judged
 * by the words of the field's name. A secure note counts only when it is one
 * token, never as prose. Anything shorter than `MIN_MASKABLE_SECRET_LENGTH` is
 * left alone, because a short value such as a PIN or a weak password collides
 * with ordinary text (operator ruling, 2026-11-14: avoid false positives).
 */

export const MIN_MASKABLE_SECRET_LENGTH = 12;

/** Words that make a bundle field a secret: `apiKey`, `client_secret`, `refresh_token`. */
const SECRET_WORDS = new Set([
  "key",
  "keys",
  "apikey",
  "token",
  "tokens",
  "secret",
  "secrets",
  "password",
  "passwords",
  "passwd",
  "passphrase",
  "credential",
  "credentials",
]);
/** An OAuth bundle names its tokens by these words alone: `{ access, refresh }`. */
const BARE_TOKEN_FIELDS = new Set(["access", "refresh", "id_token"]);
/** A last word that makes a secret-sounding field a pointer or label: `keyId`, `token_endpoint`, `accessScope`. */
const LABEL_WORDS = new Set([
  "id",
  "ids",
  "url",
  "uri",
  "endpoint",
  "type",
  "name",
  "scope",
  "scopes",
  "mode",
  "format",
  "expires",
  "expiry",
  "at",
]);

/** `refreshTokenUrl` -> ["refresh", "token", "url"]; `client_secret` -> ["client", "secret"]. */
function fieldWords(field: string): string[] {
  return field
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
}

function isSecretField(field: string): boolean {
  if (BARE_TOKEN_FIELDS.has(field)) {
    return true;
  }
  const words = fieldWords(field);
  const last = words.at(-1);
  return last !== undefined && !LABEL_WORDS.has(last) && words.some((word) => SECRET_WORDS.has(word));
}

function addValue(values: Set<string>, raw: string): void {
  const value = raw.trim();
  if (value.length >= MIN_MASKABLE_SECRET_LENGTH) {
    values.add(value);
  }
}

function collectSecretFields(node: unknown, values: Set<string>, depth: number, secretParent: boolean): void {
  if (depth > 8 || !node || typeof node !== "object") {
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      if (typeof item === "string") {
        if (secretParent) {
          addValue(values, item);
        }
      } else {
        collectSecretFields(item, values, depth + 1, secretParent);
      }
    }
    return;
  }
  for (const [field, value] of Object.entries(node as Record<string, unknown>)) {
    const named = isSecretField(field);
    if (typeof value === "string") {
      if (named) {
        addValue(values, value);
      }
    } else {
      collectSecretFields(value, values, depth + 1, named);
    }
  }
}

function parseObject(material: string): Record<string, unknown> | undefined {
  const trimmed = material.trim();
  if (!trimmed.startsWith("{")) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The values of one item that the mask may match, each at least the minimum length. */
export function maskableSecretValues(kind: VaultItemKind, material: string): string[] {
  if (kind === "certificate") {
    return [];
  }
  const values = new Set<string>();
  const bundle = kind === "oauth-bundle" || kind === "credential-bundle" ? parseObject(material) : undefined;
  if (bundle) {
    collectSecretFields(bundle, values, 0, false);
  } else if (kind === "secure-note" && /\s/u.test(material.trim())) {
    // A note in words is prose, not a credential: masking it whole would take
    // a phrase such as "production database" out of every result.
  } else {
    addValue(values, material);
  }
  return [...values];
}
