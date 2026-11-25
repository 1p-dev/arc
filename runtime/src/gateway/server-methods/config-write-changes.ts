/**
 * What a config write changed, as `config.patch` and `config.apply` answer it: each changed key path with its value
 * before and after, secrets redacted as `config.get` redacts them, and the hash the file has now. A caller learns what
 * its write did and the hash for its next write without being handed the whole config, which for an instance with many
 * agents is far larger than any change (an agent's tool result once carried ~115k tokens of it).
 *
 * The diff is `diffConfig` (`agents/tools/config-diff.ts`, the site_admin writer's diff alert) over the two configs
 * redacted, with the agent roster keyed by id so one agent's edit reads as that agent's paths and not the whole list,
 * and without the writer's own `meta` stamp. A path `diffConfigPaths` saw change that the redacted diff cannot show
 * (a secret whose old and new values both redact the same) is added with both sides redacted, so a changed secret is
 * named but never shown.
 */

import { diffConfig, persistedAgentsById, withoutGeneratedConfigMeta } from "../../agents/tools/config-diff.js";
import type { ConfigChange } from "../../agents/tools/config-diff.js";
import { readConfigFileSnapshot, resolveConfigSnapshotHash } from "../../config/config.js";
import { REDACTED_SENTINEL, redactConfigObject } from "../../config/redact-snapshot.js";
import type { ConfigUiHints } from "../../config/schema.js";
import { isPlainObject } from "../../infra/plain-object.js";

export type ConfigWriteChanges = {
  changes: ConfigChange[];
  /** Every change, before `changes` was capped. */
  changeCount: number;
  truncated: boolean;
};

/** The config as the diff reads it: no write stamp, agents keyed by id. */
function comparable(config: unknown): Record<string, unknown> {
  if (!isPlainObject(config)) {
    return {};
  }
  const projected = withoutGeneratedConfigMeta(config);
  if (isPlainObject(projected.agents) && Array.isArray(projected.agents.list)) {
    projected.agents = { ...projected.agents, list: persistedAgentsById(projected) };
  }
  return projected;
}

/** Pure. The redacted changes from `before` to `after`; `changedPaths` is `diffConfigPaths` of the two, unredacted. */
export function describeConfigWrite(params: {
  before: unknown;
  after: unknown;
  changedPaths: readonly string[];
  uiHints?: ConfigUiHints;
}): ConfigWriteChanges {
  const diff = diffConfig(
    comparable(redactConfigObject(params.before, params.uiHints)),
    comparable(redactConfigObject(params.after, params.uiHints)),
  );
  const shown = diff.changes.map((change) => change.path);
  const covered = (path: string) =>
    shown.some((seen) => seen === path || seen.startsWith(`${path}.`) || path.startsWith(`${seen}.`));
  const hidden: ConfigChange[] = params.changedPaths
    .filter((path) => !covered(path))
    .map((path) => ({ path, kind: "changed", before: REDACTED_SENTINEL, after: REDACTED_SENTINEL }));
  const room = Math.max(0, 100 - diff.changes.length);
  const changes = [...diff.changes, ...hidden.slice(0, room)];
  const changeCount = diff.changeCount + hidden.length;
  return { changes, changeCount, truncated: changeCount > changes.length };
}

/** The hash the config has after a write, read back from disk; null when it cannot be read. */
export async function readWrittenConfigHash(): Promise<string | null> {
  try {
    return resolveConfigSnapshotHash(await readConfigFileSnapshot());
  } catch {
    return null;
  }
}
