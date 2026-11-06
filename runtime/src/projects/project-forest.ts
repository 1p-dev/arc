import { ProjectRefusal } from "./project-refusal.js";
import { DEFAULT_PROJECT_ID, PROJECT_MAX_DEPTH } from "./types.js";

/**
 * The project tree's rules as pure functions over a parent map
 * (private-repo/1p/plans/projects/sections/07-project-parents.md section 1): one parent, at most
 * `PROJECT_MAX_DEPTH` levels, no cycles, and Default Project outside the tree.
 * `ancestry.ts` feeds them what it reads from 1p.db; restores and imports feed
 * them what an archive says. Every walk is bounded and keeps a visited set, so
 * a corrupted or crafted cyclic chain terminates.
 */

/** Project id to parent id; null at the top. */
export type ProjectForest = ReadonlyMap<string, string | null>;

export type ProjectForestEntry = { id: string; parentId: string | null };

export type ParentMoveViolation =
  | { code: "project_parent_default_project" }
  | { code: "project_parent_invalid" }
  | { code: "project_parent_cycle" }
  | { code: "project_parent_too_deep"; parentDepth: number; subtreeHeight: number };

/**
 * The project's ancestors, nearest first, at most `limit` of them. `cyclic` is
 * true when the walk met the project itself or a repeat, which a valid forest
 * never holds.
 */
export function walkAncestors(
  forest: ProjectForest,
  projectId: string,
  limit: number,
): { ids: string[]; cyclic: boolean } {
  const ids: string[] = [];
  const seen = new Set([projectId]);
  let current = forest.get(projectId) ?? null;
  while (current !== null && ids.length < limit) {
    if (seen.has(current)) {
      return { ids, cyclic: true };
    }
    seen.add(current);
    ids.push(current);
    current = forest.get(current) ?? null;
  }
  return { ids, cyclic: false };
}

function childrenIndex(forest: ProjectForest): Map<string, string[]> {
  const children = new Map<string, string[]>();
  for (const [id, parentId] of forest) {
    if (parentId !== null) {
      children.set(parentId, [...(children.get(parentId) ?? []), id]);
    }
  }
  return children;
}

/** Every descendant, breadth first, and the subtree's height (0 for a project with no children). */
export function walkDescendants(forest: ProjectForest, projectId: string): { ids: string[]; height: number } {
  const children = childrenIndex(forest);
  const ids: string[] = [];
  const seen = new Set([projectId]);
  let level = [projectId];
  let height = 0;
  while (level.length > 0) {
    const next: string[] = [];
    for (const id of level) {
      for (const child of children.get(id) ?? []) {
        if (!seen.has(child)) {
          seen.add(child);
          ids.push(child);
          next.push(child);
        }
      }
    }
    if (next.length > 0) {
      height += 1;
    }
    level = next;
  }
  return { ids, height };
}

/**
 * Whether `projectId` (null for a project being created) may take `parentId`
 * as its parent: `depth(parent) + 1 + height(moved subtree)` must stay within
 * `PROJECT_MAX_DEPTH`, where a top-level project has depth 1. A null parent
 * is always allowed and is not asked here.
 */
export function parentMoveViolation(
  forest: ProjectForest,
  projectId: string | null,
  parentId: string,
): ParentMoveViolation | null {
  if (projectId === DEFAULT_PROJECT_ID || parentId === DEFAULT_PROJECT_ID) {
    return { code: "project_parent_default_project" };
  }
  if (!forest.has(parentId)) {
    return { code: "project_parent_invalid" };
  }
  const subtree: { ids: string[]; height: number } =
    projectId === null ? { ids: [], height: 0 } : walkDescendants(forest, projectId);
  if (parentId === projectId || subtree.ids.includes(parentId)) {
    return { code: "project_parent_cycle" };
  }
  const above = walkAncestors(forest, parentId, forest.size);
  if (above.cyclic || (projectId !== null && above.ids.includes(projectId))) {
    return { code: "project_parent_cycle" };
  }
  const parentDepth = above.ids.length + 1;
  if (parentDepth + 1 + subtree.height > PROJECT_MAX_DEPTH) {
    return { code: "project_parent_too_deep", parentDepth, subtreeHeight: subtree.height };
  }
  return null;
}

/**
 * Refuse a whole forest that breaks a rule: an unknown parent, a project as
 * its own parent or ancestor, Default Project as child or parent, or a
 * project deeper than `PROJECT_MAX_DEPTH`. For restores and imports, before
 * anything is written.
 */
export function validateProjectForest(entries: ReadonlyArray<ProjectForestEntry>): void {
  const forest = new Map<string, string | null>();
  for (const entry of entries) {
    if (!forest.has(entry.id)) {
      forest.set(entry.id, entry.parentId);
    }
  }
  for (const entry of entries) {
    const parentId = entry.parentId;
    if (parentId === null) {
      continue;
    }
    if (entry.id === DEFAULT_PROJECT_ID || parentId === DEFAULT_PROJECT_ID) {
      throw new ProjectRefusal("project_parent_default_project", "Default Project can't have a parent or be one.");
    }
    if (parentId === entry.id) {
      throw new ProjectRefusal("project_parent_cycle", `Project ${entry.id} can't be its own parent.`);
    }
    if (!forest.has(parentId)) {
      throw new ProjectRefusal(
        "project_parent_invalid",
        `Project ${entry.id} names a parent, ${parentId}, that is not a project.`,
      );
    }
  }
  for (const entry of entries) {
    const chain = walkAncestors(forest, entry.id, forest.size);
    if (chain.cyclic) {
      throw new ProjectRefusal("project_parent_cycle", `Project ${entry.id} is inside its own chain of parents.`);
    }
    if (chain.ids.length + 1 > PROJECT_MAX_DEPTH) {
      throw new ProjectRefusal(
        "project_parent_too_deep",
        `Projects go at most ${PROJECT_MAX_DEPTH} levels deep; project ${entry.id} is at level ${chain.ids.length + 1}.`,
        { maxDepth: PROJECT_MAX_DEPTH },
      );
    }
  }
}

/**
 * The entries with every parent before its children, otherwise in their
 * given order. Each entry appears once; a cyclic chain, which validation
 * refuses, still comes out in some order rather than looping.
 */
export function orderParentsFirst<T extends ProjectForestEntry>(entries: readonly T[]): T[] {
  const byId = new Map<string, T>();
  for (const entry of entries) {
    if (!byId.has(entry.id)) {
      byId.set(entry.id, entry);
    }
  }
  const ordered: T[] = [];
  const placed = new Set<T>();
  for (const entry of entries) {
    const chain: T[] = [];
    const seen = new Set<string>();
    let current: T | undefined = entry;
    while (current && !placed.has(current) && !seen.has(current.id)) {
      seen.add(current.id);
      chain.push(current);
      current = current.parentId === null ? undefined : byId.get(current.parentId);
    }
    for (const item of chain.toReversed()) {
      placed.add(item);
      ordered.push(item);
    }
  }
  return ordered;
}
