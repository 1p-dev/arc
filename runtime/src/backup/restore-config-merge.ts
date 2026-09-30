// How a full restore's staged config keys join the live config.
//
// The `instance` part carries every top-level config key no packer owns,
// redacted unless secrets were ticked. On the target each carried key replaces
// the live one, with three exceptions that keep the target's own values:
//
//   - `agents.list`, which the agent applier already wrote live;
//   - every instance-bound path (the canon's list, e.g. `gateway.*`), which
//     belongs to this instance and never to a backup, even nested inside a
//     carried key;
//   - a redacted secret, which keeps the live value where there is one and is
//     otherwise dropped rather than written as the sentinel.
//
// Idempotent: merging the same staged keys twice gives the same config, which
// is what lets the boot step repeat the merge after a crash.

import { restoreRedacted } from "./redact.js";
import { isInstanceBoundConfigPath } from "./restore-deps.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Returns `staged` with every instance-bound path under `path` put back to
 * the live value (or removed when the live config has none).
 */
function keepInstanceBoundPaths(path: string, staged: unknown, live: unknown): unknown {
  if (isInstanceBoundConfigPath(path)) {
    return live;
  }
  if (!isRecord(staged)) {
    // A carried scalar or array replaces the live value whole.
    return staged;
  }
  const liveRecord = isRecord(live) ? live : {};
  const out: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(staged), ...Object.keys(liveRecord)])) {
    const childPath = `${path}.${key}`;
    const bound = isInstanceBoundConfigPath(childPath);
    if (!(key in staged) && !bound) {
      continue;
    }
    const value = bound ? liveRecord[key] : keepInstanceBoundPaths(childPath, staged[key], liveRecord[key]);
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

/** Merges staged top-level config keys into `live`, in place. */
export function mergeStagedConfigKeys(
  live: Record<string, unknown>,
  staged: Record<string, unknown>,
  keys: readonly string[],
): void {
  for (const key of keys) {
    if (isInstanceBoundConfigPath(key) || !(key in staged)) {
      continue;
    }
    let value = restoreRedacted(staged[key], live[key]);
    value = keepInstanceBoundPaths(key, value, live[key]);
    if (key === "agents") {
      const liveAgents = isRecord(live.agents) ? live.agents : {};
      const merged: Record<string, unknown> = isRecord(value) ? { ...value } : {};
      delete merged.list;
      if (liveAgents.list !== undefined) {
        merged.list = liveAgents.list;
      }
      value = merged;
    }
    if (value === undefined) {
      delete live[key];
    } else {
      live[key] = value;
    }
  }
}
