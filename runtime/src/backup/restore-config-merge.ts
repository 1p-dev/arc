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
//   - a redacted secret (`SECRET_SENTINEL`, wherever it sits: a whole key, a
//     nested value or an array item), which keeps the live value where there
//     is one and is otherwise dropped. The sentinel is never written.
//
// Idempotent: merging the same staged keys twice gives the same config, which
// is what lets the boot step repeat the merge after a crash.

import { isInstanceBoundConfigPath } from "../canon/instance-bound-config.js";
import { SECRET_SENTINEL } from "./redact.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * `staged` with every redacted value replaced by the live one, or dropped
 * (undefined) when the live config has none. An array holding a redacted item
 * keeps the live array whole, or loses its redacted items when there is none:
 * matching items by position would pair a secret with the wrong neighbour.
 */
export function dropRedactedValues(staged: unknown, live: unknown): unknown {
  if (staged === SECRET_SENTINEL) {
    return live === SECRET_SENTINEL ? undefined : live;
  }
  if (Array.isArray(staged)) {
    if (staged.includes(SECRET_SENTINEL)) {
      return Array.isArray(live) ? live : staged.filter((item) => item !== SECRET_SENTINEL);
    }
    return staged.map((item) => dropRedactedValues(item, undefined));
  }
  if (!isRecord(staged)) {
    return staged;
  }
  const liveRecord = isRecord(live) ? live : {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(staged)) {
    const kept = dropRedactedValues(value, liveRecord[key]);
    if (kept !== undefined) {
      out[key] = kept;
    }
  }
  return out;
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
    let value = dropRedactedValues(staged[key], live[key]);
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
