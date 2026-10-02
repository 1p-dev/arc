// Dependency graph + closure computation for exports.

import { yieldTurnIfDue } from "../shared/event-loop-turns.js";
import type { EntityType, Selection } from "./manifest.js";
import { parseDepId, SELECTION_KEY_BY_TYPE } from "./manifest.js";
import { getPacker, hasPacker } from "./pack.js";

export interface ResolvedEntity {
  type: EntityType;
  id: string;
  name: string;
  addedBy: "selection" | "dependency";
  dependencyReason?: string;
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
  options: {
    eligibleIds?: Partial<Record<EntityType, Set<string>>>;
    projectIds?: readonly string[];
    requiredEntities?: Array<{
      type: EntityType;
      id: string;
      reason: string;
    }>;
    /** Ids left out of an `"all"` key (server-side select all); a dependency still comes in. */
    exclude?: Partial<Record<keyof Selection, readonly string[]>>;
    /** Stops the resolving between two items (an estimate nobody waits for any more). */
    signal?: AbortSignal;
  } = {},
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
  for (const [type, key] of Object.entries(SELECTION_KEY_BY_TYPE) as Array<[EntityType, keyof Selection]>) {
    if (!hasPacker(type)) {
      continue;
    }
    await yieldTurnIfDue(options.signal);
    const ids = selection[key];
    if (ids === "all") {
      const packer = getPacker(type);
      const scopedIds = options.eligibleIds?.[type];
      const items = scopedIds
        ? await packer.list([...scopedIds], { projectIds: options.projectIds })
        : await packer.list("all", { projectIds: options.projectIds });
      const excluded = new Set(options.exclude?.[key] ?? []);
      for (const item of items) {
        if (!excluded.has(item.id)) {
          queue.push({ type, id: item.id });
        }
      }
    } else if (Array.isArray(ids) && ids.length > 0) {
      const scopedIds = options.eligibleIds?.[type];
      const invalid = scopedIds ? ids.find((id) => !scopedIds.has(id)) : undefined;
      if (invalid) {
        throw new Error(`backup: ${type} '${invalid}' is outside the selected project scope`);
      }
      for (const id of ids) {
        queue.push({ type, id });
      }
    }
  }
  const selectedKeys = new Set(queue.map(({ type, id }) => `${type}:${id}`));
  const dependencyReasons = new Map<string, string>();
  for (const required of options.requiredEntities ?? []) {
    const key = `${required.type}:${required.id}`;
    if (!selectedKeys.has(key) && !dependencyReasons.has(key)) {
      dependencyReasons.set(key, required.reason);
    }
    queue.push({ type: required.type, id: required.id });
  }

  // BFS expansion with dependency-order emission (via DFS post-order).
  const visiting = new Set<string>();

  async function visit(type: EntityType, id: string, requiredBy?: string): Promise<void> {
    await yieldTurnIfDue(options.signal);
    const key = `${type}:${id}`;
    if (seen.has(key)) {
      return;
    }
    if (visiting.has(key)) {
      return;
    } // cycle guard
    if (!hasPacker(type)) {
      return;
    }
    visiting.add(key);
    if (requiredBy && !selectedKeys.has(key) && !dependencyReasons.has(key)) {
      dependencyReasons.set(key, `required by ${requiredBy}`);
    }

    if (includeDependencies) {
      const deps = await getPacker(type).deps(id, { projectIds: options.projectIds });
      for (const dep of deps) {
        const parsed = parseDepId(dep);
        if (!parsed) {
          continue;
        }
        await visit(parsed.type, parsed.id, key);
      }
    }

    const [item] = await getPacker(type).list([id], { projectIds: options.projectIds });
    seen.add(key);
    visiting.delete(key);
    const dependencyReason = dependencyReasons.get(key);
    result.push({
      type,
      id,
      name: item?.name ?? id,
      addedBy: selectedKeys.has(key) ? "selection" : "dependency",
      ...(dependencyReason ? { dependencyReason } : {}),
    });
  }

  // Each visit is synchronous work (a packer's deps and listing read the
  // stores directly); thousands of them back to back would hold the event loop
  // for seconds, and with it every timer and request, a start's reply bound
  // included. So each visit, a dependency's included, gives a turn once the
  // loop has worked for a while (`yieldTurnIfDue`): a count of visits per turn
  // held the loop for 2 s at a time where each visit cost 70 ms.
  for (const { type, id } of queue) {
    await visit(type, id);
  }

  return result;
}
