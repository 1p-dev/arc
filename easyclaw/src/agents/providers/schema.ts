import { z } from "zod";

// Write-boundary validator for the providers store (src/agents/providers/store.ts).
// Provider CONNECTION lives in the gateway-owned SQLite store, never in config --
// this schema validates RPC/tool payloads before they are persisted. Strict:
// unknown top-level keys are rejected, so additions must land in the
// ProviderRecord type + this schema together.
//
// CREDENTIALS NEVER ENTER THE STORE. `.strict()` blocks a top-level `apiKey`,
// and `assertNoCredentialFields` walks the whole payload (including `meta` and
// nested header maps) to reject any credential-ish key, wherever it hides. Keys
// stay in auth-profiles / the credentials-file pattern (operator rule: no inline
// secrets in config or here).

/**
 * Normalised key fragments that mark a value as a credential. Matched as
 * substrings against the lower-cased, separator-stripped key, so `apiKey`,
 * `api_key`, `X-Api-Key`, `authToken`, and `Authorization` are all caught while
 * benign keys like `author` or `keyword` are not.
 */
const CREDENTIAL_KEY_FRAGMENTS = [
  "apikey",
  "secret",
  "token",
  "password",
  "passwd",
  "bearer",
  "credential",
  "authorization",
  "accesskey",
  "privatekey",
  "clientsecret",
] as const;

function normaliseKey(key: string): string {
  return key.toLowerCase().replace(/[-_\s]/g, "");
}

/**
 * True when a key names a credential (matched as a normalised substring, so
 * `apiKey` / `api_key` / `X-Api-Key` / `Authorization` all hit, `author` does
 * not). Shared with the seeding migration + connection scrub so every code path
 * that touches provider connection uses ONE definition of "this is a secret".
 */
export function isCredentialKey(key: string): boolean {
  const normalised = normaliseKey(key);
  return CREDENTIAL_KEY_FRAGMENTS.some((fragment) => normalised.includes(fragment));
}

/**
 * Non-throwing sibling of `assertNoCredentialFields`: true when a value carries
 * a credential-ish key anywhere within it. The connection scrub uses this to
 * refuse to remove a provider block that still holds an inline secret (removing
 * it would silently drop the key), so credentials are migrated to auth-profiles
 * first rather than lost.
 */
export function hasCredentialField(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => hasCredentialField(item));
  }
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (isCredentialKey(key) || hasCredentialField(child)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Recursively reject any credential-ish key anywhere in the payload. Throws an
 * Error naming the offending path so the RPC layer can surface a clear message.
 * Defence in depth on top of the schema's `.strict()` top level -- the store
 * must never hold a secret, even buried in `meta.headers`.
 */
export function assertNoCredentialFields(value: unknown, path = "provider"): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoCredentialFields(item, `${path}[${index}]`));
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (isCredentialKey(key)) {
        throw new Error(
          `credential field "${path}.${key}" is not allowed in the providers store; ` +
            `keys belong in auth-profiles, not provider connection`,
        );
      }
      assertNoCredentialFields(child, `${path}.${key}`);
    }
  }
}

/**
 * Connection-only provider record as accepted over the wire. Mirrors
 * `ProviderRecord` (store.ts) minus `position` (the store appends/orders it) and
 * minus any credential. `meta` is an open record for non-secret display/headers;
 * `assertNoCredentialFields` polices its contents separately.
 */
export const ProviderWriteSchema = z
  .object({
    id: z.string().min(1),
    type: z.string().min(1),
    baseUrl: z.string().min(1).optional(),
    api: z.string().min(1).optional(),
    enabled: z.boolean().optional(),
    discovery: z.boolean().optional(),
    meta: z.record(z.string(), z.unknown()).optional(),
    position: z.number().int().min(0).optional(),
  })
  .strict();

export type ProviderWrite = z.infer<typeof ProviderWriteSchema>;
