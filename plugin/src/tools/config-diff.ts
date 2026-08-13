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

export type PersistedConfigDiff = {
  /** Full logical state: root config plus file-backed agents keyed by id. */
  diff: ConfigDiff;
  /** The physical openclaw.json projection, retained for size-loss checks. */
  configDiff: ConfigDiff;
  /** Per-agent registrations only, keyed by id for stable, exact paths. */
  agentDiff: ConfigDiff;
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

function configWithoutAgentList(config: Record<string, unknown>): Record<string, unknown> {
  const projected = { ...config };
  if (!isPlainObject(config.agents)) return projected;
  const { list: _list, ...agents } = config.agents;
  if (Object.keys(agents).length > 0) projected.agents = agents;
  else delete projected.agents;
  return projected;
}

export function persistedAgentsById(config: Record<string, unknown>): Record<string, unknown> {
  const list = isPlainObject(config.agents) && Array.isArray(config.agents.list)
    ? config.agents.list
    : [];
  const entries = list
    .filter((entry): entry is Record<string, unknown> =>
      isPlainObject(entry) && typeof entry.id === "string" && entry.id.length > 0)
    .map((entry) => [entry.id as string, entry] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  return Object.fromEntries(entries);
}

function logicalPersistedState(
  rootConfig: Record<string, unknown>,
  composedConfig: Record<string, unknown>,
): Record<string, unknown> {
  const root = configWithoutAgentList(rootConfig);
  const agents = persistedAgentsById(composedConfig);
  const rootAgents = isPlainObject(root.agents) ? root.agents : {};
  return { ...root, agents: { ...rootAgents, list: agents } };
}

/**
 * Diff the state that was actually persisted across both storage surfaces.
 *
 * `openclaw.json` does not contain `agents.list` in files-only mode, while the
 * authoritative registrations live in `agents/<id>/agent.json`. A root-only
 * diff therefore hides real agent changes. The combined diff uses an id-keyed
 * logical roster so it reports exact paths without array-order noise or the
 * phantom whole-roster addition fixed by #146.
 */
export function diffPersistedConfig(params: {
  beforeRoot: Record<string, unknown>;
  beforeComposed: Record<string, unknown>;
  afterRoot: Record<string, unknown>;
  afterComposed: Record<string, unknown>;
}): PersistedConfigDiff {
  const beforeAgents = { agents: { list: persistedAgentsById(params.beforeComposed) } };
  const afterAgents = { agents: { list: persistedAgentsById(params.afterComposed) } };
  return {
    diff: diffConfig(
      logicalPersistedState(params.beforeRoot, params.beforeComposed),
      logicalPersistedState(params.afterRoot, params.afterComposed),
    ),
    configDiff: diffConfig(params.beforeRoot, params.afterRoot),
    agentDiff: diffConfig(beforeAgents, afterAgents),
  };
}

/** Return intended agent changes that did not survive the write/read-back. */
export function unpersistedAgentIds(params: {
  beforeComposed: Record<string, unknown>;
  expectedComposed: Record<string, unknown>;
  actualComposed: Record<string, unknown>;
}): string[] {
  const before = persistedAgentsById(params.beforeComposed);
  const expected = persistedAgentsById(params.expectedComposed);
  const actual = persistedAgentsById(params.actualComposed);
  const ids = new Set([...Object.keys(before), ...Object.keys(expected)]);
  return [...ids]
    .filter((id) => diffConfig(before[id], expected[id]).changeCount > 0)
    .filter((id) => diffConfig(actual[id], expected[id]).changeCount > 0)
    .sort();
}

/** Remove gateway-maintained write metadata from a root config comparison. */
export function withoutGeneratedConfigMeta(
  config: Record<string, unknown>,
): Record<string, unknown> {
  const projected = { ...config };
  if (!isPlainObject(config.meta)) return projected;
  const {
    lastTouchedAt: _lastTouchedAt,
    lastTouchedVersion: _lastTouchedVersion,
    ...meta
  } = config.meta;
  if (Object.keys(meta).length > 0) projected.meta = meta;
  else delete projected.meta;
  return projected;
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
