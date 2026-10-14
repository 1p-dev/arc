import { REDACTED_SENTINEL } from "./redact-snapshot.js";
import { isSecretRefShape } from "./redact-snapshot.secret-ref.js";

/**
 * `config.get` hands out a redacted view: every secret reference keeps its
 * shape but its `id` is replaced with REDACTED_SENTINEL so real vault ids never
 * cross the wire. That view is safe to read and fatal to persist -- writing it
 * back replaces each pointer with a string that resolves to nothing, and every
 * consumer of that secret is disabled at the next boot with
 * `native Player One Vault item is unavailable`.
 *
 * It happened on 2026-08-19: a `config.get` was followed 200ms later by a
 * config write, which cost both Telegram bot tokens, both Slack tokens and the
 * runtime auth token. The secrets themselves were never touched -- the vault
 * items stayed `active` -- but nothing could find them any more, and the
 * poisoned file rotated through every backup within hours, so the clean copies
 * were gone by the time anyone noticed.
 *
 * No caller intends this. Rather than trusting each writer not to round-trip a
 * snapshot, the guard sits on the one path they all share: the sentinel is
 * never a legitimate value to store, so a write carrying one is repaired from
 * the config already on disk, or refused when there is nothing to repair from.
 */

export type SecretRefGuardResult = {
  /** Paths whose redacted id was restored from the previous config. */
  restored: string[];
  /** Paths carrying a sentinel with no previous id to recover. */
  unrecoverable: string[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function previousIdAt(previous: unknown, path: readonly string[]): string | undefined {
  let cursor: unknown = previous;
  for (const segment of path) {
    if (Array.isArray(cursor)) {
      const index = Number(segment);
      if (!Number.isInteger(index)) {
        return undefined;
      }
      cursor = cursor[index];
      continue;
    }
    if (!isRecord(cursor)) {
      return undefined;
    }
    cursor = cursor[segment];
  }
  if (!isRecord(cursor)) {
    return undefined;
  }
  const id = cursor.id;
  return typeof id === "string" && id && id !== REDACTED_SENTINEL ? id : undefined;
}

/**
 * Repairs `next` in place. Returns what it had to do, so the caller can decide
 * whether to log, refuse, or both.
 */
export function restoreRedactedSecretRefs(next: unknown, previous: unknown): SecretRefGuardResult {
  const restored: string[] = [];
  const unrecoverable: string[] = [];

  const walk = (node: unknown, path: string[]): void => {
    if (Array.isArray(node)) {
      node.forEach((entry, index) => walk(entry, path.concat(String(index))));
      return;
    }
    if (!isRecord(node)) {
      return;
    }

    if (isSecretRefShape(node) && node.id === REDACTED_SENTINEL) {
      const recovered = previousIdAt(previous, path);
      const label = path.join(".") || "(root)";
      if (recovered) {
        node.id = recovered;
        restored.push(label);
      } else {
        unrecoverable.push(label);
      }
      // A secret ref has no nested refs worth walking into.
      return;
    }

    for (const [key, value] of Object.entries(node)) {
      walk(value, path.concat(key));
    }
  };

  walk(next, []);
  return { restored, unrecoverable };
}

export class RedactedSecretRefWriteError extends Error {
  readonly paths: string[];
  constructor(paths: string[]) {
    super(
      `Refusing to write config: ${paths.length} secret reference${paths.length === 1 ? "" : "s"} ` +
        `carry the redaction placeholder with no stored id to recover (${paths.join(", ")}). ` +
        "This write came from a redacted snapshot (config.get) rather than the real config; " +
        "persisting it would leave those secrets unreachable.",
    );
    this.name = "RedactedSecretRefWriteError";
    this.paths = paths;
  }
}
