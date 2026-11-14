import type { VaultItemKind } from "./types.js";

/**
 * Which of a vault item's stored values the tool-result mask
 * (`agents/tool-result-mask.ts`) may take out of what a tool prints.
 *
 * The mask matches EXACT values only, so the question here is which stored
 * strings are secrets, never what a secret looks like. A certificate is public,
 * so it is never masked. A JSON bundle (OAuth, a credential bundle) holds
 * non-secret fields next to its secrets, such as a provider, a username, an
 * account id or an expiry; only its secret-named string fields count. Anything
 * shorter than `MIN_MASKABLE_SECRET_LENGTH` is left alone, because a short value
 * such as a PIN or a weak password collides with ordinary text (operator ruling,
 * 2026-11-14: avoid false positives).
 */

export const MIN_MASKABLE_SECRET_LENGTH = 12;

/** A bundle field that holds a secret, judged by its name. */
const SECRET_FIELD = /(?:key|token|secret|password|passwd|access|refresh|credential|private)/iu;
/** Names that look secret but hold a pointer or label: `keyId`, `tokenUrl`, `token_type`. */
const NON_SECRET_SUFFIX = /(?:id|url|uri|type|name|expires|expiry|at)$/iu;

function addValue(values: Set<string>, raw: string): void {
  const value = raw.trim();
  if (value.length >= MIN_MASKABLE_SECRET_LENGTH) {
    values.add(value);
  }
}

function collectSecretFields(node: unknown, values: Set<string>, depth: number): void {
  if (depth > 8 || !node || typeof node !== "object") {
    return;
  }
  for (const [field, value] of Object.entries(node as Record<string, unknown>)) {
    if (typeof value === "string") {
      if (SECRET_FIELD.test(field) && !NON_SECRET_SUFFIX.test(field)) {
        addValue(values, value);
      }
    } else {
      collectSecretFields(value, values, depth + 1);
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
    collectSecretFields(bundle, values, 0);
  } else {
    addValue(values, material);
  }
  return [...values];
}
