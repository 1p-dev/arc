/**
 * Who else here holds a Fold project: the one place that decides whether the
 * instance may delete, re-point or sweep one (private-repo/1p/plans/
 * memory-space-providers/sections/10-one-registry-of-memory-spaces.md, "One
 * registry": an index the instance did not make, or that anything else here
 * reaches, is never deleted from here). A claim is any of:
 *
 * - a Workspace bound to it;
 * - a Memory Space bound to it, other than the one asking;
 * - a Fold source somebody added or made their own on it: a plain source, or
 *   a connected memory's index record;
 * - a Fold source on it that a project searches as a source edge;
 * - a memory connected from an account whose space it is, live or kept to be
 *   connected again, a repository space among them (its project is adopted,
 *   and never created, renamed or deleted from here).
 *
 * The catalogue row discovery wrote for the project, with no edge, is the
 * instance's own record of it and goes with it, so it is no claim. Ids are
 * compared lower-cased: Fold's are, and a stored or typed one may not be.
 * `knowledge/fold-manager.ts` (a Space's delete, a workspace's detach, the
 * attach's heal) and `knowledge/fold-heal.ts` (the orphan sweep) ask here;
 * `registry.guard.test.ts` fails on a claim decided anywhere else.
 */

import { countFoldSourceProjectLinks, listFoldSources, listFoldSourcesOfProject } from "../context-sources/store.js";
import { getOrchestrationDb, sqlParams } from "../player-one-db/orchestration-store.js";
import { isAccountMemorySpaceKind, listStoredMemorySpaces } from "./store.js";

export type FoldProjectRef = { id: string | null; slug: string | null };

/** Who asks, whose own binding is not a claim on its own project. */
export type ClaimAsker = { memorySlug?: string; workspaceId?: string };

function lower(value: string | null | undefined): string {
  return value?.trim().toLowerCase() ?? "";
}

function workspaceClaim(id: string, asker: ClaimAsker): string | null {
  const row = getOrchestrationDb()
    .prepare("SELECT id, name FROM workspaces WHERE lower(foldProjectId) = ? AND id <> ? LIMIT 1")
    .get(...sqlParams(id, asker.workspaceId ?? "")) as { id: string; name?: string | null } | undefined;
  return row ? `workspace:${row.name ?? row.id}` : null;
}

function memorySystemClaim(project: FoldProjectRef, asker: ClaimAsker): string | null {
  const id = lower(project.id);
  const slug = lower(project.slug);
  const row = getOrchestrationDb()
    .prepare(
      `SELECT slug FROM memory_systems
        WHERE slug <> ? AND ((? <> '' AND lower(fold_project_id) = ?) OR (? <> '' AND lower(fold_project) = ?))
        LIMIT 1`,
    )
    .get(...sqlParams(asker.memorySlug ?? "", id, id, slug, slug)) as { slug: string } | undefined;
  return row ? `memory-system:${row.slug}` : null;
}

function sourceClaim(id: string): string | null {
  const source = listFoldSourcesOfProject(id).find(
    (candidate) => candidate.isManual || countFoldSourceProjectLinks(candidate.id) > 0,
  );
  return source ? `fold-source:${source.id}` : null;
}

function connectedMemoryClaim(id: string): string | null {
  const space = listStoredMemorySpaces().find((row) => isAccountMemorySpaceKind(row.kind) && lower(row.spaceId) === id);
  return space ? `connected-memory:${space.id}` : null;
}

/**
 * The first claim on the project that is not the asker's own, named for a
 * reason line (`workspace:<name>`, `memory-system:<slug>`, `fold-source:<id>`,
 * `connected-memory:<id>`), or null when nothing here holds it.
 */
export function foldProjectClaim(project: FoldProjectRef, asker: ClaimAsker = {}): string | null {
  const id = lower(project.id);
  return (
    (id ? workspaceClaim(id, asker) : null) ??
    memorySystemClaim(project, asker) ??
    (id ? sourceClaim(id) : null) ??
    (id ? connectedMemoryClaim(id) : null)
  );
}

/** Every project something here holds, by id and by slug, for the orphan sweep. */
export function claimedFoldProjects(): { ids: Set<string>; slugs: Set<string> } {
  const ids = new Set<string>();
  const slugs = new Set<string>();
  const db = getOrchestrationDb();
  for (const row of db
    .prepare("SELECT foldProjectId FROM workspaces WHERE foldProjectId IS NOT NULL AND foldProjectId != ''")
    .all() as Array<{ foldProjectId: string }>) {
    ids.add(lower(row.foldProjectId));
  }
  for (const row of db.prepare("SELECT fold_project, fold_project_id FROM memory_systems").all() as Array<{
    fold_project: string | null;
    fold_project_id: string | null;
  }>) {
    if (row.fold_project_id) {
      ids.add(lower(row.fold_project_id));
    }
    if (row.fold_project) {
      slugs.add(row.fold_project);
    }
  }
  for (const source of listFoldSources()) {
    if (source.foldProjectId && (source.isManual || countFoldSourceProjectLinks(source.id) > 0)) {
      ids.add(lower(source.foldProjectId));
    }
  }
  for (const space of listStoredMemorySpaces()) {
    if (isAccountMemorySpaceKind(space.kind)) {
      ids.add(lower(space.spaceId));
    }
  }
  return { ids, slugs };
}
