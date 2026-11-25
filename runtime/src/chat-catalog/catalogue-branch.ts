import { sqlParams } from "../player-one-db/orchestration-store.js";
import { isTeamExcludedSessionKey, MAX_LINEAGE_DEPTH } from "../sessions/session-lineage.js";
import { sessionIndexSetLineage } from "./session-index.js";
import { getChatCatalogDb as getDb } from "./store.js";

/**
 * A branch of the chat catalogue, by the catalogue's own lead links
 * (`session_index.leadKey`), and the projection's root and depth kept true to
 * them.
 *
 * A move or a detach (`sessions/arc-move-store.ts`, `arc-place-store.ts`)
 * restamps the branch it reads from sessions.db. A catalogue row with no
 * sessions.db row (a start that never got a runtime row) is not in that read,
 * so it kept the old root and depth, and the arc's tree, which reads the
 * catalogue by root, showed it under the chat its branch had left (A-1125-11,
 * 25 Nov 2026: five "Unnamed chat" rows under the operator's chat). So the
 * writers re-root the catalogue's branch too, and a sweep repairs the rows an
 * earlier build left behind.
 */

/** A row below a session in the catalogue: its key, its own lead, and how many levels below. */
export type CatalogueBranchNode = { key: string; leadKey: string; depth: number };

/**
 * Every catalogue row below a session, through `leadKey`, at most the depth an
 * arc holds, each once at its nearest depth. Rows in the Trash are included:
 * their lineage moves with their lead's, as their sessions.db rows do.
 */
export function readCatalogueBranch(sessionKey: string): CatalogueBranchNode[] {
  const rows = getDb()
    .prepare(
      `WITH RECURSIVE below(key, leadKey, depth) AS (
         SELECT sessionKey, leadKey, 1 FROM session_index WHERE leadKey = ?
         UNION
         SELECT s.sessionKey, s.leadKey, below.depth + 1
           FROM session_index s JOIN below ON s.leadKey = below.key
          WHERE below.depth < ?
       )
       SELECT key, leadKey, MIN(depth) AS depth FROM below WHERE key <> ? GROUP BY key ORDER BY depth, key`,
    )
    .all(...sqlParams(sessionKey, MAX_LINEAGE_DEPTH, sessionKey)) as Array<{
    key: string;
    leadKey: string;
    depth: number;
  }>;
  return rows.map((row) => ({ key: row.key, leadKey: row.leadKey, depth: Number(row.depth) }));
}

/**
 * Give every catalogue row below a session the root it now has, at its depth
 * below the session's own: what a move or a detach writes after the
 * sessions.db branch. Safe to repeat. Answers the rows it wrote.
 */
export function reRootCatalogueBranch(params: { sessionKey: string; rootKey: string; depth: number }): string[] {
  const branch = readCatalogueBranch(params.sessionKey);
  for (const node of branch) {
    sessionIndexSetLineage(node.key, {
      leadKey: node.leadKey,
      rootKey: params.rootKey,
      depth: params.depth + node.depth,
    });
  }
  return branch.map((node) => node.key);
}

/** A catalogue row's lineage, as the repair reads it. */
export type CatalogueLineageRow = { key: string; leadKey: string | null; rootKey: string | null; depth: number };

/** One row the repair would change. */
export type CatalogueLineageFix = {
  key: string;
  leadKey: string;
  fromRoot: string | null;
  toRoot: string;
  fromDepth: number;
  toDepth: number;
};

/** Every catalogue row's lineage, for the repair. Rows only: no blob is read. */
export function readCatalogueLineageRows(): CatalogueLineageRow[] {
  const rows = getDb().prepare(`SELECT sessionKey, leadKey, rootKey, depth FROM session_index`).all() as Array<{
    sessionKey: string;
    leadKey: string | null;
    rootKey: string | null;
    depth: number | null;
  }>;
  return rows.map((row) => ({
    key: row.sessionKey,
    leadKey: row.leadKey ?? null,
    rootKey: row.rootKey ?? null,
    depth: Number(row.depth ?? 0),
  }));
}

/**
 * Pure. The rows whose root or depth their catalogue lead chain disproves: the
 * top of the chain (a row with no lead) is the root, and the hops to it the
 * depth. Only rows `mayRepair` allows: the caller leaves alone a row that
 * sessions.db stamps, which the lineage sweep owns. A chain that reaches a lead
 * the catalogue does not hold, loops, or runs past the depth an arc holds
 * proves nothing, and its row is left as it is. A scheduled or flow run is in
 * no team.
 */
export function planCatalogueLineageRepair(
  rows: readonly CatalogueLineageRow[],
  mayRepair: (key: string) => boolean,
): CatalogueLineageFix[] {
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const fixes: CatalogueLineageFix[] = [];
  for (const row of rows) {
    if (!row.leadKey || isTeamExcludedSessionKey(row.key)) {
      continue;
    }
    const top = topOf(row, byKey);
    if (!top || (top.rootKey === row.rootKey && top.depth === row.depth) || !mayRepair(row.key)) {
      continue;
    }
    fixes.push({
      key: row.key,
      leadKey: row.leadKey,
      fromRoot: row.rootKey,
      toRoot: top.rootKey,
      fromDepth: row.depth,
      toDepth: top.depth,
    });
  }
  return fixes;
}

function topOf(
  row: CatalogueLineageRow,
  byKey: ReadonlyMap<string, CatalogueLineageRow>,
): { rootKey: string; depth: number } | undefined {
  const seen = new Set([row.key]);
  let cursor = row;
  for (let hops = 0; hops <= MAX_LINEAGE_DEPTH; hops += 1) {
    if (!cursor.leadKey) {
      return { rootKey: cursor.key, depth: hops };
    }
    const lead = byKey.get(cursor.leadKey);
    if (!lead || seen.has(lead.key)) {
      return undefined;
    }
    seen.add(lead.key);
    cursor = lead;
  }
  return undefined;
}

/** Write the repair's fixes, each through the catalogue's one lineage writer. */
export function applyCatalogueLineageRepair(fixes: readonly CatalogueLineageFix[]): void {
  for (const fix of fixes) {
    sessionIndexSetLineage(fix.key, { leadKey: fix.leadKey, rootKey: fix.toRoot, depth: fix.toDepth });
  }
}
