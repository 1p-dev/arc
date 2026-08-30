// Content-level secret redaction for backups.
//
// `isSecretPath` (in pack.ts) only filters whole files by name. That misses
// secrets embedded INSIDE structured payloads we dump verbatim — model/provider
// API keys and MCP tokens in an agent's openclaw.json entry, credential fields
// on DB rows, env maps on a compiled flow build. When an export runs with
// includeSecrets=false we replace the VALUES of secret-named keys with a
// sentinel; on import without secrets we restore the live value where one
// exists (so we never wipe a credential) or drop the key (the secret was never
// exported).

export const SECRET_SENTINEL = "__REDACTED__";

// Keys whose values are treated as secret-bearing (substring, case-insensitive).
const SECRET_KEY_RE =
  /(api[-_]?key|secret|token|password|passwd|credential|private[-_]?key|access[-_]?key|client[-_]?secret|refresh[-_]?token|authorization|bearer|passphrase)/i;

// Exact key names that hold secret-bearing content but don't match the pattern.
const SECRET_KEY_EXACT = new Set(["env", "environment"]);

export function isSecretKey(key: string): boolean {
  return SECRET_KEY_EXACT.has(key.toLowerCase()) || SECRET_KEY_RE.test(key);
}

/**
 * Deep-clone `value`, replacing the value of any secret-named key with the
 * sentinel. Non-secret structure is preserved. Safe on primitives.
 */
export function redactSecrets<T>(value: T): T {
  return deepRedact(value) as T;
}

function deepRedact(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(deepRedact);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = isSecretKey(k) ? SECRET_SENTINEL : deepRedact(val);
    }
    return out;
  }
  return v;
}

/**
 * Produce a copy of `incoming` where every sentinel value is replaced by the
 * matching value from `existing` (preserve live secret) or, if `existing` has
 * none, dropped entirely (the secret was never exported — don't write the
 * literal sentinel into live state).
 */
export function restoreRedacted(incoming: unknown, existing: unknown): unknown {
  if (Array.isArray(incoming)) {
    return incoming.map((item, i) =>
      restoreRedacted(item, Array.isArray(existing) ? existing[i] : undefined),
    );
  }
  if (incoming && typeof incoming === "object") {
    const ex =
      existing && typeof existing === "object"
        ? (existing as Record<string, unknown>)
        : undefined;
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(incoming as Record<string, unknown>)) {
      if (val === SECRET_SENTINEL) {
        const live = ex ? ex[k] : undefined;
        if (live !== undefined && live !== SECRET_SENTINEL) out[k] = live;
        // else: drop the key — the secret is unavailable.
      } else {
        out[k] = restoreRedacted(val, ex ? ex[k] : undefined);
      }
    }
    return out;
  }
  return incoming;
}
