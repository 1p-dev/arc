import { isRecord } from "../utils.js";
import type { OpenClawConfig } from "./types.js";
import { validateConfigObjectWithPlugins } from "./validation.js";
import { OpenClawSchema } from "./zod-schema.js";

/**
 * Boot-only config sanitizer.
 *
 * The gateway must not crash-loop on a config that merely drifted out of schema
 * after an upgrade (a removed feature key, a tightened enum). When the on-disk
 * config fails strict validation at boot, this strips the *offending paths only*
 * and re-validates, so the gateway can start on the valid remainder in a logged
 * degraded mode. Every valid field -- including security-relevant ones -- is
 * preserved; only the keys that fail their own schema are dropped, reverting to
 * the schema's (fail-closed) defaults.
 *
 * This NEVER runs on the strict paths (write validation stays strict, so bad
 * writes are still rejected), and it cannot open an insecure surface: the
 * security/network invariants are enforced by separate fatal guards
 * (gateway bind/auth/origin), not by this schema parse.
 */

const MAX_SANITIZE_ITERATIONS = 200;
// A config that needs this many drops to validate is too far gone to trust --
// fall back to the fatal path rather than booting something unrecognizable.
const MAX_DROPPED_PATHS = 100;

export type BootConfigSanitizeResult = {
  /** Config that now passes validation, with model/agent/session defaults applied. */
  config: OpenClawConfig;
  /** Dot-paths that were removed to reach a valid config, for logging. */
  droppedPaths: string[];
};

function formatPath(segments: ReadonlyArray<string | number>): string {
  return segments.map((segment) => String(segment)).join(".");
}

// Refuse to drop $include directives or prototype-pollution keys: silently
// dropping an $include would discard whole config sections, so we bail to the
// fatal path instead.
function isProtectedKey(key: string): boolean {
  return key.startsWith("$") || key === "__proto__" || key === "prototype" || key === "constructor";
}

function deleteAtSegments(root: unknown, segments: ReadonlyArray<string | number>): boolean {
  if (segments.length === 0 || !isRecord(root)) {
    return false;
  }
  let parent: unknown = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i];
    if (Array.isArray(parent)) {
      const index = Number(segment);
      if (!Number.isInteger(index)) {
        return false;
      }
      parent = parent[index];
    } else if (isRecord(parent)) {
      parent = parent[String(segment)];
    } else {
      return false;
    }
    if (parent === undefined || parent === null) {
      return false;
    }
  }
  const last = segments[segments.length - 1];
  if (Array.isArray(parent)) {
    const index = Number(last);
    if (!Number.isInteger(index) || index < 0 || index >= parent.length) {
      return false;
    }
    parent.splice(index, 1);
    return true;
  }
  if (isRecord(parent)) {
    const key = String(last);
    if (!Object.prototype.hasOwnProperty.call(parent, key)) {
      return false;
    }
    delete parent[key];
    return true;
  }
  return false;
}

function nearestArrayItemSegments(
  root: unknown,
  segments: ReadonlyArray<string | number>,
): Array<string | number> | null {
  let current: unknown = root;
  let nearest: Array<string | number> | null = null;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (Array.isArray(current)) {
      const itemIndex = Number(segment);
      if (!Number.isInteger(itemIndex) || itemIndex < 0 || itemIndex >= current.length) {
        return nearest;
      }
      nearest = segments.slice(0, index + 1);
      current = current[itemIndex];
    } else if (isRecord(current)) {
      current = current[String(segment)];
    } else {
      return nearest;
    }
    if (current === undefined || current === null) {
      return nearest;
    }
  }
  return nearest;
}

function coerceZodSegments(path: unknown): Array<string | number> {
  if (!Array.isArray(path)) {
    return [];
  }
  return path.filter(
    (segment): segment is string | number =>
      typeof segment === "string" || typeof segment === "number",
  );
}

export function sanitizeConfigForBoot(resolvedRaw: unknown): BootConfigSanitizeResult | null {
  // Only sanitize a real, non-empty config object. Empty/parse-failed inputs
  // have nothing to preserve -- sanitizing them would silently wipe the config.
  if (!isRecord(resolvedRaw) || Object.keys(resolvedRaw).length === 0) {
    return null;
  }

  const current = structuredClone(resolvedRaw);
  const droppedPaths: string[] = [];

  const recordDrop = (segments: ReadonlyArray<string | number>): boolean => {
    const last = segments[segments.length - 1];
    if (typeof last === "string" && isProtectedKey(last)) {
      return false;
    }
    if (droppedPaths.length >= MAX_DROPPED_PATHS) {
      return false;
    }
    if (!deleteAtSegments(current, segments)) {
      return false;
    }
    droppedPaths.push(formatPath(segments));
    return true;
  };

  const recordIssueDrop = (segments: ReadonlyArray<string | number>): boolean => {
    const last = segments[segments.length - 1];
    if (typeof last === "string" && isProtectedKey(last)) {
      return false;
    }
    if (recordDrop(segments)) {
      return true;
    }
    const arrayItem = nearestArrayItemSegments(current, segments);
    if (arrayItem && recordDrop(arrayItem)) {
      return true;
    }
    // Required-field fallback (the 1.1 matrix's F1 crash-loop class): a
    // violation at a path that cannot be dropped -- the required field is
    // MISSING, or dropping its invalid value re-failed as required at the same
    // path -- is repaired by dropping the nearest ENCLOSING record that does
    // exist, loudly, so the gateway boots degraded and the reconcile/scrub
    // machinery gets its chance (the #221/boot-order principle: the repair
    // must run before anything fatal). Walking up stops at a protected key --
    // dropping above an $include would discard its whole section -- and at the
    // root, and every rung still honors MAX_DROPPED_PATHS.
    for (let length = segments.length - 1; length >= 1; length -= 1) {
      const ancestor = segments.slice(0, length);
      const ancestorLast = ancestor[ancestor.length - 1];
      if (typeof ancestorLast === "string" && isProtectedKey(ancestorLast)) {
        return false;
      }
      if (recordDrop(ancestor)) {
        return true;
      }
    }
    return false;
  };

  for (let iteration = 0; iteration < MAX_SANITIZE_ITERATIONS; iteration += 1) {
    const parsed = OpenClawSchema.safeParse(current);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      if (!issue) {
        return null;
      }
      const basePath = coerceZodSegments(issue.path);
      if (issue.code === "unrecognized_keys") {
        const keys = Array.isArray((issue as { keys?: unknown }).keys)
          ? (issue as { keys: unknown[] }).keys.filter(
              (key): key is string => typeof key === "string",
            )
          : [];
        if (keys.length === 0) {
          return null;
        }
        let droppedAny = false;
        for (const key of keys) {
          if (isProtectedKey(key)) {
            return null;
          }
          if (recordDrop([...basePath, key])) {
            droppedAny = true;
          }
        }
        if (!droppedAny) {
          return null;
        }
        continue;
      }
      // A type/shape error at the root cannot be stripped to anything usable.
      if (basePath.length === 0) {
        return null;
      }
      if (!recordIssueDrop(basePath)) {
        return null;
      }
      continue;
    }

    // Schema parse passes -- run the full semantic + plugin validation (the same
    // gate the snapshot uses) to converge on a genuinely valid config.
    const validated = validateConfigObjectWithPlugins(current);
    if (validated.ok) {
      if (droppedPaths.length === 0) {
        return null;
      }
      return { config: validated.config, droppedPaths };
    }
    const issue = validated.issues.find((candidate) => candidate.path && candidate.path.length > 0);
    if (!issue) {
      return null;
    }
    if (!recordIssueDrop(issue.path.split("."))) {
      return null;
    }
  }

  return null;
}
