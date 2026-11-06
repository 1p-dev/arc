import type { DatabaseSync } from "node:sqlite";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { parentMoveViolation, walkAncestors, walkDescendants, type ParentMoveViolation } from "./project-forest.js";
import { ProjectRefusal, projectParentInvalid } from "./project-refusal.js";
import { DEFAULT_PROJECT_ID, PROJECT_MAX_DEPTH } from "./types.js";

export { orderParentsFirst, validateProjectForest } from "./project-forest.js";

/**
 * The one owner of `projects.parent_id` (private-repo/1p/plans/projects/sections/07-project-parents.md
 * C3): nothing else in `runtime/src` names the column, apart from its DDL in
 * `player-one-db/project-parents-schema.ts` (`ancestry.one-owner.test.ts`).
 *
 * Nothing here is cached. `context-sources/service.ts` forbids caching project
 * and ACL facts, and the chain decides what knowledge a project inherits, so a
 * move takes effect on the next read. Every walk is bounded and keeps a visited
 * set, so a corrupted cyclic chain terminates; there is no recursive CTE, whose
 * `UNION` does not stop a cycle that carries a depth column.
 */

/** One level above a project; depth 1 is the parent, 2 the grandparent. */
export type ProjectAncestor = { id: string; name: string; depth: number };

export function readProjectParentIds(db: DatabaseSync): Map<string, string | null> {
  const rows = db.prepare("SELECT id, parent_id FROM projects").all() as Array<{
    id: string;
    parent_id: string | null;
  }>;
  return new Map(rows.map((row) => [row.id, row.parent_id ?? null]));
}

export function readProjectParentId(db: DatabaseSync, projectId: string): string | null {
  const row = db.prepare("SELECT parent_id FROM projects WHERE id = ?").get(projectId) as
    | { parent_id: string | null }
    | undefined;
  return row?.parent_id ?? null;
}

/**
 * The levels above a project, nearest first, at most `PROJECT_MAX_DEPTH - 1`
 * of them. The walk is `walkAncestors`, the tree's one walk. Default Project
 * stays outside the tree on this read path too, whatever the table holds: it
 * has no levels above, and the walk stops before it, so a hand-edited pointer
 * can neither give every unfiled session a parent's knowledge nor pass
 * Default's links down.
 */
export function listProjectAncestors(projectId: string): ProjectAncestor[] {
  if (projectId === DEFAULT_PROJECT_ID) {
    return [];
  }
  const db = getPlayerOneDb();
  const read = db.prepare("SELECT name FROM projects WHERE id = ?");
  const ancestors: ProjectAncestor[] = [];
  for (const id of walkAncestors(readProjectParentIds(db), projectId, PROJECT_MAX_DEPTH - 1).ids) {
    const row = id === DEFAULT_PROJECT_ID ? undefined : (read.get(id) as { name: string } | undefined);
    if (!row) {
      break;
    }
    ancestors.push({ id, name: row.name, depth: ancestors.length + 1 });
  }
  return ancestors;
}

/** The project's direct children, by name. */
export function listProjectChildren(projectId: string): Array<{ id: string; name: string }> {
  return getPlayerOneDb()
    .prepare("SELECT id, name FROM projects WHERE parent_id = ? AND id <> ? ORDER BY name COLLATE NOCASE, id")
    .all(projectId, projectId) as Array<{ id: string; name: string }>;
}

/** Every project below this one, breadth first. */
export function listProjectDescendantIds(projectId: string): string[] {
  return walkDescendants(readProjectParentIds(getPlayerOneDb()), projectId).ids;
}

/**
 * The projects and every project below them, each once. A change to what a
 * project connects is a change for its sub-projects, which inherit it, so
 * every knowledge update event names them too.
 */
export function withProjectDescendants(projectIds: readonly string[]): string[] {
  const forest = readProjectParentIds(getPlayerOneDb());
  return [...new Set(projectIds.flatMap((projectId) => [projectId, ...walkDescendants(forest, projectId).ids]))];
}

/**
 * A project's name, for the sentences that name it. Null for a project being
 * created (no id yet) or an id that names no project.
 */
export function readProjectName(db: DatabaseSync, projectId: string | null): string | null {
  if (projectId === null) {
    return null;
  }
  const row = db.prepare("SELECT name FROM projects WHERE id = ?").get(projectId) as { name: string } | undefined;
  return row?.name ?? null;
}

function refusalFor(
  violation: ParentMoveViolation,
  names: { project: string | null; parent: string | null; sameProject: boolean },
): ProjectRefusal {
  // Each stand-in for a missing name is cased for where it sits in its
  // sentence: the live run read "so A new project would reach level 4."
  const parent = names.parent ?? "That project";
  if (violation.code === "project_parent_too_deep") {
    const reach = violation.parentDepth + 1 + violation.subtreeHeight;
    const project = names.project ?? "a new project";
    const moved = violation.subtreeHeight > 0 ? `${project} and its sub-projects` : project;
    return new ProjectRefusal(
      violation.code,
      `Projects go at most ${PROJECT_MAX_DEPTH} levels deep. ${parent} is at level ${violation.parentDepth}, so ${moved} would reach level ${reach}.`,
      { maxDepth: PROJECT_MAX_DEPTH, parentDepth: violation.parentDepth, wouldReach: reach },
    );
  }
  if (violation.code === "project_parent_cycle") {
    return new ProjectRefusal(
      violation.code,
      names.sameProject
        ? `${names.project ?? "This project"} can't be its own parent.`
        : `${parent} is one of ${names.project ?? "this project"}'s sub-projects, so it can't be its parent.`,
    );
  }
  if (violation.code === "project_parent_invalid") {
    return projectParentInvalid();
  }
  return new ProjectRefusal(violation.code, "Default Project can't have a parent or be one.");
}

/**
 * Refuse a parent the tree does not allow, with the C6 codes. `projectId` is
 * null for a project being created, and `name` is that project's name, which
 * has no row to read it from yet. A null parent (top level) is always
 * allowed. Read inside the caller's `BEGIN IMMEDIATE`, so two moves cannot
 * race into a cycle.
 */
export function assertProjectParentAllowed(
  db: DatabaseSync,
  input: { projectId: string | null; parentId: string | null; name?: string },
): void {
  if (input.parentId === null) {
    return;
  }
  const violation = parentMoveViolation(readProjectParentIds(db), input.projectId, input.parentId);
  if (violation) {
    throw refusalFor(violation, {
      project: input.name ?? readProjectName(db, input.projectId),
      parent: readProjectName(db, input.parentId),
      sameProject: input.projectId === input.parentId,
    });
  }
}

/** Write the pointer. The caller holds `BEGIN IMMEDIATE` and has asserted. */
export function writeProjectParent(db: DatabaseSync, projectId: string, parentId: string | null): void {
  db.prepare("UPDATE projects SET parent_id = ? WHERE id = ?").run(parentId, projectId);
}
