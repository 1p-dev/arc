/**
 * Pure precedence logic: given every catalog entry carrying a name, pick the
 * body that wins for a resolution context, and expose the full override chain.
 *
 * Precedence (highest first), matching the shipped behavior the plugin
 * implemented and runtime/assets/docs/skills.md documents:
 *   project > workspace (own agent only) > role > custom > bundled > child
 *
 * Pure by contract: no I/O, no clock -- unit-testable with plain objects.
 */

import type { CatalogEntry, ResolveContext } from "./types.js";

const KIND_RANK: Record<string, number> = {
  project: 0,
  workspace: 1,
  role: 2,
  custom: 3,
  bundled: 4,
  child: 5,
};

/**
 * A project body ranks by its layer in the project skill scope: nearer layers
 * are stronger, and every layer stays inside the project tier, below the
 * workspace. A project outside the scope does not apply.
 */
function projectRank(projectId: string | undefined, projectIds: readonly string[]): number {
  const layer = projectId ? projectIds.indexOf(projectId) : -1;
  return layer < 0 ? Infinity : KIND_RANK.project + layer / projectIds.length;
}

/** Lower is stronger. Entries not applicable to the context rank Infinity. */
export function rankEntry(entry: CatalogEntry, ctx: ResolveContext): number {
  const { source } = entry;
  switch (source.kind) {
    case "project":
      return projectRank(source.projectId, ctx.projectIds ?? []);
    case "workspace":
      return ctx.agentId && source.agentId === ctx.agentId ? KIND_RANK.workspace : Infinity;
    default:
      return KIND_RANK[source.kind] ?? Infinity;
  }
}

/** All applicable bodies for a name, strongest first. Stable for equal ranks. */
export function overrideChain(entries: CatalogEntry[], ctx: ResolveContext): CatalogEntry[] {
  return entries
    .map((entry, i) => ({ entry, rank: rankEntry(entry, ctx), i }))
    .filter((r) => r.rank !== Infinity)
    .toSorted((a, b) => a.rank - b.rank || a.i - b.i)
    .map((r) => r.entry);
}

/** The winning body for a name in this context, or null. */
export function pickWinner(entries: CatalogEntry[], ctx: ResolveContext): CatalogEntry | null {
  return overrideChain(entries, ctx)[0] ?? null;
}

/**
 * True when a stronger-than-shipped body exists for this name in this context.
 * Lets shipped skills resolve catalog-direct and probe overrides only where
 * one actually exists (operator decision, 2026-08-17).
 */
export function hasOverride(entries: CatalogEntry[], ctx: ResolveContext): boolean {
  const winner = pickWinner(entries, ctx);
  if (!winner) {
    return false;
  }
  return winner.source.kind === "project" || winner.source.kind === "workspace";
}
