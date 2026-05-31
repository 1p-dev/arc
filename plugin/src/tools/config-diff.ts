/**
 * config-diff -- compute a human-readable diff between two config snapshots,
 * plus a size-drop "anomaly" signal. Used by the site_admin config writer so
 * every write reports back what changed (the diff alert) without a separate
 * tool. Pure + dependency-free so it can be unit-tested directly.
 */

export type ConfigChange = {
  path: string;
  kind: "added" | "removed" | "changed";
  before?: unknown;
  after?: unknown;
};

export type ConfigDiff = {
  changes: ConfigChange[];
  /** Total change count before truncation (changes[] may be capped). */
  changeCount: number;
  truncated: boolean;
  bytesBefore: number;
  bytesAfter: number;
  /** Negative when the file shrank. */
  bytesDelta: number;
  /**
   * True when the new config is less than half the size of a non-trivial old
   * one -- the same heuristic openclaw uses to flag a likely data-loss write.
   * Mirrors the #73 "size-drop" alert so the caller can refuse/double-check.
   */
  suspiciousShrink: boolean;
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function truncate(value: unknown): unknown {
  // Keep the diff report bounded -- never echo a 30 KB subtree back.
  let s: string;
  try {
    s = JSON.stringify(value);
  } catch {
    return "[unserialisable]";
  }
  if (s === undefined) return undefined;
  if (s.length <= 200) return value;
  return `${s.slice(0, 200)}… (${s.length} chars)`;
}

const MAX_CHANGES = 100;

/**
 * Deep key-path diff. Records leaf-level adds/removes/changes. Objects recurse;
 * arrays and scalars are compared whole (by JSON equality).
 */
export function diffConfig(before: unknown, after: unknown): ConfigDiff {
  const changes: ConfigChange[] = [];
  let changeCount = 0;

  const walk = (a: unknown, b: unknown, prefix: string): void => {
    if (isPlainObject(a) && isPlainObject(b)) {
      const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
      for (const key of keys) {
        const path = prefix ? `${prefix}.${key}` : key;
        const hasA = key in a;
        const hasB = key in b;
        if (hasA && !hasB) {
          record({ path, kind: "removed", before: truncate(a[key]) });
        } else if (!hasA && hasB) {
          record({ path, kind: "added", after: truncate(b[key]) });
        } else {
          walk(a[key], b[key], path);
        }
      }
      return;
    }
    // Leaf (scalar or array) -- compare by JSON equality.
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      record({ path: prefix || "<root>", kind: "changed", before: truncate(a), after: truncate(b) });
    }
  };

  const record = (c: ConfigChange) => {
    changeCount++;
    if (changes.length < MAX_CHANGES) changes.push(c);
  };

  walk(before, after, "");

  const bytesBefore = byteLen(before);
  const bytesAfter = byteLen(after);
  return {
    changes,
    changeCount,
    truncated: changeCount > changes.length,
    bytesBefore,
    bytesAfter,
    bytesDelta: bytesAfter - bytesBefore,
    suspiciousShrink: bytesBefore >= 512 && bytesAfter < bytesBefore * 0.5,
  };
}

function byteLen(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value ?? null), "utf-8");
  } catch {
    return 0;
  }
}

/** One-line human summary for logs / tool result messages. */
export function summariseConfigDiff(diff: ConfigDiff): string {
  if (diff.changeCount === 0) return "no changes";
  const head = diff.changes
    .slice(0, 8)
    .map((c) => (c.kind === "changed" ? `~${c.path}` : c.kind === "added" ? `+${c.path}` : `-${c.path}`))
    .join(", ");
  const more = diff.changeCount > 8 ? `, +${diff.changeCount - 8} more` : "";
  const shrink = diff.suspiciousShrink
    ? ` ⚠️ size dropped ${diff.bytesBefore}→${diff.bytesAfter} bytes (possible data loss)`
    : "";
  return `${diff.changeCount} change(s): ${head}${more}${shrink}`;
}
