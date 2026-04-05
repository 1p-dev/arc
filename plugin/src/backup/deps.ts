// Dependency graph + closure computation for exports.

import type { EntityType, Selection } from "./manifest.js";
import { parseDepId } from "./manifest.js";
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
 * import can apply them without foreign-key-like races.
 */
export function resolveSelection(
  selection: Selection,
  includeDependencies: boolean,
): ResolvedEntity[] {
  const seen = new Set<string>();
  const result: ResolvedEntity[] = [];

  const selectedByType: Array<{ type: EntityType; ids: "all" | string[] }> = [
    { type: "agent", ids: selection.agents ?? [] },
    { type: "skill", ids: selection.skills ?? [] },
    { type: "settings", ids: selection.settings ?? [] },
    { type: "workspace", ids: selection.workspaces ?? [] },
    { type: "session", ids: selection.sessions ?? [] },
    { type: "job", ids: selection.jobs ?? [] },
    { type: "cron", ids: selection.crons ?? [] },
  ];

  // Expand "all" into concrete ids via each packer's list() method.
  const queue: Array<{ type: EntityType; id: string }> = [];
  for (const sel of selectedByType) {
    if (!hasPacker(sel.type)) continue;
    const ids = sel.ids;
    if (ids === "all") {
      const packer = getPacker(sel.type);
      for (const item of packer.list("all")) {
        queue.push({ type: sel.type, id: item.id });
      }
    } else if (Array.isArray(ids) && ids.length > 0) {
      for (const id of ids) queue.push({ type: sel.type, id });
    }
  }

  // BFS expansion with dependency-order emission (via DFS post-order).
  const visiting = new Set<string>();

  function visit(type: EntityType, id: string): void {
    const key = `${type}:${id}`;
    if (seen.has(key)) return;
    if (visiting.has(key)) return; // cycle guard
    if (!hasPacker(type)) return;
    visiting.add(key);

    if (includeDependencies) {
      const packer = getPacker(type);
      const deps = packer.deps(id);
      for (const dep of deps) {
        const parsed = parseDepId(dep);
        if (!parsed) continue;
        visit(parsed.type, parsed.id);
      }
    }

    const packer = getPacker(type);
    const [item] = packer.list([id]);
    seen.add(key);
    visiting.delete(key);
    result.push({ type, id, name: item?.name ?? id });
  }

  for (const { type, id } of queue) {
    visit(type, id);
  }

  return result;
}
