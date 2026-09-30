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

import { coerceSecretRef, parseEnvTemplateSecretRef } from "../config/types.secrets.js";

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
  if (Array.isArray(v)) {
    return v.map(deepRedact);
  }
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = isSecretKey(k) ? SECRET_SENTINEL : deepRedact(val);
    }
    return out;
  }
  return v;
}

/** A value that names a secret without holding it: a SecretRef (a vault item among them) or a `${VAR}` template. */
export function isSecretReference(value: unknown): boolean {
  return coerceSecretRef(value) !== null || parseEnvTemplateSecretRef(value) !== null;
}

/**
 * Deep-clone `value`, replacing every STRING under a secret-named key with the
 * sentinel, however deep, while keeping what `redactSecrets` would lose and
 * the target needs: secret references (a `vault:` item, a `${VAR}`), which
 * name a secret without holding it, and numbers and flags (`maxTokens`,
 * `requireToken`), which are settings that merely have a secret-sounding name.
 *
 * `topLevelSections`: the top-level keys are section names (`secrets` is the
 * secret providers section of the config, not a secret), so only the exact
 * secret names (`env`) apply there. What the `instance` packer uses for the
 * config and every JSON file and database value it carries without secrets.
 */
export function redactSecretValues<T>(value: T, options: { topLevelSections?: boolean } = {}): T {
  const walk = (node: unknown, secret: boolean): unknown => {
    if (typeof node === "string") {
      return secret && !isSecretReference(node) ? SECRET_SENTINEL : node;
    }
    if (Array.isArray(node)) {
      return node.map((item) => walk(item, secret));
    }
    if (node && typeof node === "object") {
      if (secret && isSecretReference(node)) {
        return structuredClone(node);
      }
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(node as Record<string, unknown>)) {
        out[key] = walk(item, secret || isSecretKey(key));
      }
      return out;
    }
    return node;
  };
  if (options.topLevelSections && value && typeof value === "object" && !Array.isArray(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = walk(item, SECRET_KEY_EXACT.has(key.toLowerCase()));
    }
    return out as T;
  }
  return walk(value, false) as T;
}

/**
 * Produce a copy of `incoming` where every sentinel value is replaced by the
 * matching value from `existing` (preserve live secret) or, if `existing` has
 * none, dropped entirely (the secret was never exported — don't write the
 * literal sentinel into live state).
 */
export function restoreRedacted(incoming: unknown, existing: unknown): unknown {
  if (Array.isArray(incoming)) {
    return incoming.map((item, i) => restoreRedacted(item, Array.isArray(existing) ? existing[i] : undefined));
  }
  if (incoming && typeof incoming === "object") {
    const ex = existing && typeof existing === "object" ? (existing as Record<string, unknown>) : undefined;
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(incoming as Record<string, unknown>)) {
      if (val === SECRET_SENTINEL) {
        const live = ex ? ex[k] : undefined;
        if (live !== undefined && live !== SECRET_SENTINEL) {
          out[k] = live;
        }
        // else: drop the key — the secret is unavailable.
      } else {
        out[k] = restoreRedacted(val, ex ? ex[k] : undefined);
      }
    }
    return out;
  }
  return incoming;
}
