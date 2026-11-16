import { DEFAULT_PROJECT_ID } from "@/monitors/projects";

/**
 * The project tree as the UI lists it (private-repo/1p/plans/projects/sections/07-project-parents.md,
 * C10). A project has at most one parent and the runtime keeps the tree within
 * `maxProjectDepth` levels; this module turns the flat `project.list` into the
 * rows every picker and list draws, so the tree reads the same everywhere.
 *
 * It is the only UI module that reads a project's `parentId`
 * (`project-tree-one-owner.test.ts`). Every walk keeps a visited set, so a
 * corrupted cyclic chain, which the runtime refuses to write, still ends.
 */

export type ProjectTreeInput = {
  id: string;
  name: string;
  description?: string | null;
  parentId?: string | null;
};

/**
 * One row of the tree: depth 0 is a top-level project. `excluded` marks a
 * project the caller left out that stays only so its children still read
 * under it; it cannot be chosen. `context` marks an ancestor a search kept
 * only to say where a match sits: it did not match itself, so a keyboard
 * stepping through the results passes over it.
 */
export type ProjectTreeRow<T extends ProjectTreeInput> = {
  project: T;
  depth: number;
  excluded?: true;
  context?: true;
};

/** Between the levels of a project's path, as in "Northwind Holding › Europe". */
export const PROJECT_PATH_SEPARATOR = " › ";

/** The parent a project names, when that parent is in the list and is not the project itself. */
function knownParentId<T extends ProjectTreeInput>(project: T, byId: ReadonlyMap<string, T>): string | null {
  const parentId = project.parentId;
  return typeof parentId === "string" && parentId !== project.id && byId.has(parentId) ? parentId : null;
}

function indexById<T extends ProjectTreeInput>(projects: readonly T[]): Map<string, T> {
  return new Map(projects.map((project) => [project.id, project]));
}

function groupByParent<T extends ProjectTreeInput>(projects: readonly T[]): Map<string | null, T[]> {
  const byId = indexById(projects);
  const children = new Map<string | null, T[]>();
  for (const project of projects) {
    const parentId = knownParentId(project, byId);
    const siblings = children.get(parentId) ?? [];
    siblings.push(project);
    children.set(parentId, siblings);
  }
  return children;
}

/**
 * Every project in tree order. Top-level projects sort by the selector's rule,
 * pinned first and then by most recent use, newest first; children sort the
 * same way inside their parent. A pinned child stays under its parent, so
 * pinning the parent is what brings a group to the top. Ties keep the order
 * the projects came in. A project whose parent is not in the list is listed at
 * the top level.
 */
export function projectTreeRows<T extends ProjectTreeInput>(
  projects: T[],
  pinnedIds: Set<string>,
  recentUsage: Record<string, number> = {},
): Array<ProjectTreeRow<T>> {
  const children = groupByParent(projects);
  const rank = (project: T): [number, number] => [
    pinnedIds.has(project.id) ? 0 : 1,
    -(recentUsage[project.id] ?? 0),
  ];
  const sorted = (group: readonly T[] | undefined): T[] =>
    [...(group ?? [])].sort((a, b) => {
      const [pinnedA, recentA] = rank(a);
      const [pinnedB, recentB] = rank(b);
      return pinnedA - pinnedB || recentA - recentB;
    });
  const rows: Array<ProjectTreeRow<T>> = [];
  const visited = new Set<string>();
  const visit = (project: T, depth: number) => {
    if (visited.has(project.id)) return;
    visited.add(project.id);
    rows.push({ project, depth });
    for (const child of sorted(children.get(project.id))) visit(child, depth + 1);
  };
  for (const project of sorted(children.get(null))) visit(project, 0);
  // Projects in a parent cycle are reached from no top-level project. The
  // runtime refuses to write one; if one is read anyway, its projects are
  // listed at the top level rather than lost from every picker.
  for (const project of sorted(projects.filter((candidate) => !visited.has(candidate.id)))) {
    visit(project, 0);
  }
  return rows;
}

/**
 * Whether the hairline under the pinned groups falls before `rows[index]`. A
 * group is pinned by its top-level project, so only a top-level row whose pin
 * differs from the top-level row before it starts the next group.
 */
export function separatesPinnedGroup(
  rows: ReadonlyArray<{ project: { id: string }; depth: number }>,
  index: number,
  pinnedIds: ReadonlySet<string>,
): boolean {
  const row = rows[index];
  if (!row || row.depth !== 0) return false;
  for (let previous = index - 1; previous >= 0; previous -= 1) {
    if (rows[previous].depth === 0) {
      return pinnedIds.has(rows[previous].project.id) !== pinnedIds.has(row.project.id);
    }
  }
  return false;
}

function matchesNeedle(project: ProjectTreeInput, needle: string): boolean {
  return (
    project.name.toLocaleLowerCase().includes(needle) ||
    Boolean(project.description?.toLocaleLowerCase().includes(needle))
  );
}

/**
 * The rows a search and an exclusion leave. A match on a project keeps its
 * ancestors above it, so the list still says where it sits; those that did
 * not match themselves come back marked `context`. An excluded
 * project goes, while its ancestors and children stay at their true depth
 * (moving a chat out of Acme still lists Europe under Northwind Holding). Where an
 * excluded project has children left in the list, it stays as an `excluded`
 * row above them, so they never read as a sibling's children.
 */
export function filterProjectTreeRows<T extends ProjectTreeInput>(
  rows: Array<ProjectTreeRow<T>>,
  needle: string,
  excludeIds?: readonly string[],
): Array<ProjectTreeRow<T>> {
  const excluded = new Set(excludeIds ?? []);
  const query = needle.trim().toLocaleLowerCase();
  const kept = new Set<number>();
  const matched = new Set<number>();
  const path: number[] = [];
  rows.forEach((row, index) => {
    path.length = Math.min(path.length, row.depth);
    path[row.depth] = index;
    if (excluded.has(row.project.id) || (query && !matchesNeedle(row.project, query))) return;
    matched.add(index);
    for (const keptIndex of path) {
      if (keptIndex !== undefined) kept.add(keptIndex);
    }
  });
  return rows.flatMap((row, index): Array<ProjectTreeRow<T>> => {
    if (!kept.has(index)) return [];
    if (excluded.has(row.project.id)) return [{ ...row, excluded: true as const }];
    return [matched.has(index) ? row : { ...row, context: true as const }];
  });
}

/** A project's ancestors, nearest first: its parent, then its grandparent. */
export function projectAncestors<T extends ProjectTreeInput>(projects: readonly T[], projectId: string): T[] {
  const byId = indexById(projects);
  const ancestors: T[] = [];
  const seen = new Set([projectId]);
  let current = byId.get(projectId);
  while (current) {
    const parentId = knownParentId(current, byId);
    if (!parentId || seen.has(parentId)) break;
    seen.add(parentId);
    current = byId.get(parentId);
    if (current) ancestors.push(current);
  }
  return ancestors;
}

/**
 * Where a project sits, top level first: "Northwind Holding › Europe" for Acme Ltd,
 * or with `includeSelf` "Northwind Holding › Europe › Acme Ltd". Empty for a project
 * with no parent.
 */
export function projectBreadcrumb(
  projects: readonly ProjectTreeInput[],
  projectId: string,
  options: { includeSelf?: boolean } = {},
): string {
  const ancestors = projectAncestors(projects, projectId);
  if (ancestors.length === 0) return "";
  const names = ancestors.reverse().map((ancestor) => ancestor.name);
  const self = options.includeSelf ? projects.find((project) => project.id === projectId) : undefined;
  if (self) names.push(self.name);
  return names.join(PROJECT_PATH_SEPARATOR);
}

/**
 * What assistive technology hears after a tree row's name, since the indent
 * alone says nothing to it: where the project sits ("In Northwind Holding › Europe")
 * and, in a move picker, that the row is the current project. Empty for a
 * top-level row that is not the current project.
 */
export function projectRowDescription(
  projects: readonly ProjectTreeInput[],
  projectId: string,
  options: { current?: boolean } = {},
): string {
  const path = projectBreadcrumb(projects, projectId);
  return [path ? `In ${path}` : "", options.current ? "The current project" : ""].filter(Boolean).join(". ");
}

/** A project's direct children, by name. */
export function projectChildren<T extends ProjectTreeInput>(projects: readonly T[], projectId: string): T[] {
  return [...(groupByParent(projects).get(projectId) ?? [])].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Every project below a project, nearest level first and by name inside a
 * level: "Europe, Beta GmbH, Acme Ltd" under Northwind Holding. These are the
 * projects that get what it passes on.
 */
export function projectDescendants<T extends ProjectTreeInput>(projects: readonly T[], projectId: string): T[] {
  const descendants: T[] = [];
  const seen = new Set([projectId]);
  let level = [projectId];
  while (level.length > 0) {
    const next = level
      .flatMap((id) => projectChildren(projects, id))
      .filter((child) => !seen.has(child.id))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const child of next) seen.add(child.id);
    descendants.push(...next);
    level = next.map((child) => child.id);
  }
  return descendants;
}

/** A project's descendants at every level below it, and how many levels they reach. */
function projectSubtree(projects: readonly ProjectTreeInput[], projectId: string): { ids: Set<string>; height: number } {
  const children = groupByParent(projects);
  const ids = new Set<string>();
  let height = 0;
  let level = [projectId];
  while (level.length > 0) {
    const next: string[] = [];
    for (const id of level) {
      for (const child of children.get(id) ?? []) {
        if (child.id === projectId || ids.has(child.id)) continue;
        ids.add(child.id);
        next.push(child.id);
      }
    }
    if (next.length > 0) height += 1;
    level = next;
  }
  return { ids, height };
}

/**
 * The projects that can be `projectId`'s parent (null for a project being
 * created): never Default Project, the project itself or one of its
 * descendants, and only where the parent's depth, plus one, plus the height of
 * the subtree that moves with the project stays within `maxDepth`. The runtime
 * enforces the same rule; this only keeps the picker from offering a refusal.
 */
export function validParentOptions<T extends ProjectTreeInput>(
  projects: T[],
  projectId: string | null,
  maxDepth: number,
): T[] {
  const subtree = projectId ? projectSubtree(projects, projectId) : { ids: new Set<string>(), height: 0 };
  return projects.filter((candidate) => {
    if (candidate.id === DEFAULT_PROJECT_ID || candidate.id === projectId || subtree.ids.has(candidate.id)) {
      return false;
    }
    const candidateDepth = projectAncestors(projects, candidate.id).length + 1;
    return candidateDepth + 1 + subtree.height <= maxDepth;
  });
}
