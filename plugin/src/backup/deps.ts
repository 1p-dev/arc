// Dependency graph + closure computation for exports.

import type { EntityType, Selection } from "./manifest.js";
import { parseDepId, SELECTION_KEY_BY_TYPE } from "./manifest.js";
import { getPacker, hasPacker } from "./pack.js";

export interface ResolvedEntity {
  type: EntityType;
  id: string;
  name: string;
}

/**
 * Given a selection + flags, compute the full ordered list of entities to
 * pack. When `includeDependencies` is true, recursively walks `deps()` for
 * every selected entity and adds anything missing.
 *
 * Returns entities in dependency order (deps before dependents) so the
 * import can apply them without foreign-key-like races. Async because some
 * packers (flows) enumerate from disk.
 */
export async function resolveSelection(
  selection: Selection,
  includeDependencies: boolean,
): Promise<ResolvedEntity[]> {
  // Reject unknown selection keys instead of silently ignoring them (the old
  // hardcoded list dropped any type it didn't enumerate).
  const knownKeys = new Set<string>(Object.values(SELECTION_KEY_BY_TYPE));
  for (const key of Object.keys(selection)) {
    if (!knownKeys.has(key)) {
      throw new Error(`backup: unknown selection key '${key}'`);
    }
  }

  const seen = new Set<string>();
  const result: ResolvedEntity[] = [];

  // Expand "all" / explicit ids into a queue, driven by the canonical map so a
  // newly added entity type is picked up automatically.
  const queue: Array<{ type: EntityType; id: string }> = [];
  for (const [type, key] of Object.entries(SELECTION_KEY_BY_TYPE) as Array<
    [EntityType, keyof Selection]
  >) {
    if (!hasPacker(type)) continue;
    const ids = selection[key];
    if (ids === "all") {
      const packer = getPacker(type);
      for (const item of await packer.list("all")) {
        queue.push({ type, id: item.id });
      }
    } else if (Array.isArray(ids) && ids.length > 0) {
      for (const id of ids) queue.push({ type, id });
    }
  }

  // BFS expansion with dependency-order emission (via DFS post-order).
  const visiting = new Set<string>();

  async function visit(type: EntityType, id: string): Promise<void> {
    const key = `${type}:${id}`;
    if (seen.has(key)) return;
    if (visiting.has(key)) return; // cycle guard
    if (!hasPacker(type)) return;
    visiting.add(key);

    if (includeDependencies) {
      const deps = await getPacker(type).deps(id);
      for (const dep of deps) {
        const parsed = parseDepId(dep);
        if (!parsed) continue;
        await visit(parsed.type, parsed.id);
      }
    }

    const [item] = await getPacker(type).list([id]);
    seen.add(key);
    visiting.delete(key);
    result.push({ type, id, name: item?.name ?? id });
  }

  for (const { type, id } of queue) {
    await visit(type, id);
  }

  return result;
}
