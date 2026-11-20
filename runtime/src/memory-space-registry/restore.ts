/**
 * The registry rows a full restore takes from an archive (operator ruling for
 * the memory space registry lane, 2026-11-20). A full backup carries only the
 * memories connected from an account (`backup/census.ts`,
 * `MEMORY_SPACES_CARRIED`), beside their accounts; their places travel in the
 * project graph by registry id (`backup/import-connected-memories.ts`). On the
 * target each stays inactive, listed as "connect again", until it is connected
 * again from its account, which proves the space with the key there and gives
 * it an index record: its index record is the source instance's own and never
 * travels, so search never opens a dead source, and no source on the target
 * makes it live without that connect.
 *
 * A repository space travels the same way, with its repository facts read
 * again as strictly as Fold's listing is read (`repository-facts.ts`): a row
 * whose facts do not read is left out, never taken as a plain connected one.
 *
 * An archive is outside the process, so every row is read as hostile
 * (AGENTS.md, "Attack what you build"): only a row connected from an account is taken, never
 * one of the instance's own (whose `index_made` would let a delete reach an
 * index the target never made), never one whose id, or whose provider and
 * space id, is a name one of the instance's own spaces answers to (its
 * registry id or its slug), and never over a row of another kind or of another
 * id for the same space; an account it names is kept only when that account
 * is here at the same provider; and nothing it says about a level held, an
 * index source or an index made here is believed. A row left out takes the
 * links the import wrote for it along, when its id names nothing here, so no
 * link points at nothing.
 *
 * Two steps ask: the import's apply, which stages only the rows this admits
 * and plans places only for them (`backup/apply-instance.ts`), and the boot
 * step that writes each row (`backup/boot-restore.ts`).
 */

import type { DatabaseSync } from "node:sqlite";
import { readRepositoryFacts } from "../memory-providers/repository-facts.js";
import { isMemoryProviderId, type MemoryProviderId } from "../memory-providers/types.js";
import { ACCOUNT_MEMORY_SPACE_KINDS_SQL, isAccountMemorySpaceKind, type AccountMemorySpaceKind } from "./kinds.js";

/** The table a full restore's row dump names, which `backup/boot-restore.ts` hands each of its rows here for. */
export const MEMORY_SPACES_TABLE = "memory_spaces";

/** The names the instance's own spaces answer to, lower-cased: their registry ids (also their space ids) and their slugs. */
export type InstanceSpaceNames = ReadonlySet<string>;

function text(value: unknown, max = 200): string | null {
  return typeof value === "string" && value.trim() && value.length <= max ? value.trim() : null;
}

function stamp(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : Date.now();
}

/** A repository row's facts, as the registry stores them, or null when they do not read. */
function repositoryJson(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048) {
    return null;
  }
  try {
    const facts = readRepositoryFacts(JSON.parse(value));
    return facts ? JSON.stringify(facts) : null;
  } catch {
    return null;
  }
}

/**
 * Every name the instance's own spaces answer to: the registry's rows of its
 * own and, where the restore can read it, orchestration.db's spaces (an
 * import's, before the registry records them).
 */
export function instanceSpaceNames(playerOne: DatabaseSync, orchestration?: DatabaseSync | null): InstanceSpaceNames {
  const names = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim()) {
      names.add(value.trim().toLowerCase());
    }
  };
  for (const row of playerOne
    .prepare(`SELECT id, space_id FROM memory_spaces WHERE NOT (${ACCOUNT_MEMORY_SPACE_KINDS_SQL})`)
    .all() as Array<{ id: unknown; space_id: unknown }>) {
    add(row.id);
    add(row.space_id);
  }
  for (const row of (orchestration?.prepare("SELECT memory_id, slug FROM memory_systems").all() ?? []) as Array<{
    memory_id: unknown;
    slug: unknown;
  }>) {
    add(row.memory_id);
    add(row.slug);
  }
  return names;
}

/**
 * A dumped row as a space connected from an account a restore may take, or
 * null: its id, kind, provider, the space's id there and, for a repository
 * space, its facts as they read again.
 */
export function readRestorableConnectedRow(
  row: Record<string, unknown>,
  names: InstanceSpaceNames,
): {
  id: string;
  kind: AccountMemorySpaceKind;
  provider: MemoryProviderId;
  spaceId: string;
  repository: string | null;
} | null {
  const id = text(row.id);
  const provider = text(row.provider, 64);
  const spaceId = text(row.space_id)?.toLowerCase() ?? null;
  const kind = row.kind;
  if (!isAccountMemorySpaceKind(kind) || !id || !provider || !isMemoryProviderId(provider) || !spaceId) {
    return null;
  }
  const repository = kind === "repository" ? repositoryJson(row.repository_json) : null;
  if (kind === "repository" && !repository) {
    return null;
  }
  // Never a name of one of the instance's own spaces, as its id or as its space.
  if (names.has(id.toLowerCase()) || names.has(spaceId)) {
    return null;
  }
  return { id, kind, provider, spaceId, repository };
}

/** The rows of a dump a restore stages for its boot step: only those it may take. */
export function restorableConnectedRows(
  rows: readonly Record<string, unknown>[],
  names: InstanceSpaceNames,
): Record<string, unknown>[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const read = readRestorableConnectedRow(row, names);
    if (!read || seen.has(read.id)) {
      return false;
    }
    seen.add(read.id);
    return true;
  });
}

/** The account the row may keep: one here, at the row's provider. */
function accountHere(db: DatabaseSync, account: string | null, provider: string): string | null {
  if (!account) {
    return null;
  }
  const row = db.prepare("SELECT id, provider FROM memory_accounts WHERE id = ?").get(account) as
    | { id: string; provider: string }
    | undefined;
  return row && row.provider === provider ? row.id : null;
}

/**
 * The links an import wrote for a row the restore leaves out go with it, so
 * none points at nothing, unless its id names something here: a registry
 * row, or one of the instance's own spaces (whose links they are).
 */
function dropLinksOfLeftOut(db: DatabaseSync, row: Record<string, unknown>, names: InstanceSpaceNames): void {
  const id = text(row.id);
  if (!id || names.has(id.toLowerCase()) || db.prepare("SELECT 1 FROM memory_spaces WHERE id = ?").get(id)) {
    return;
  }
  db.prepare("DELETE FROM project_links WHERE entity_type = 'memory' AND entity_id = ?").run(id);
  db.prepare("DELETE FROM global_links WHERE entity_type = 'memory' AND entity_id = ?").run(id);
  db.prepare("DELETE FROM project_knowledge_settings WHERE item_type = 'memory' AND item_id = ?").run(id);
}

/** The row to write, or null; the decision alone. */
function admittedRow(
  db: DatabaseSync,
  row: Record<string, unknown>,
  names: InstanceSpaceNames,
): Record<string, unknown> | null {
  const read = readRestorableConnectedRow(row, names);
  if (!read) {
    return null;
  }
  const { id, kind, provider, spaceId, repository } = read;
  const sameId = db.prepare("SELECT kind FROM memory_spaces WHERE id = ?").get(id) as { kind: string } | undefined;
  if (sameId && sameId.kind !== kind) {
    return null;
  }
  const sameSpace = db
    .prepare("SELECT id FROM memory_spaces WHERE provider = ? AND space_id = ? AND id <> ?")
    .get(provider, spaceId, id);
  if (sameSpace) {
    return null;
  }
  return {
    id,
    kind,
    provider,
    space_id: spaceId,
    title: text(row.title),
    // A local title the operator set is theirs, kept through a restore; the provider's own comes with it.
    title_from: row.title_from === "local" ? "local" : null,
    provider_title: text(row.provider_title),
    account: accountHere(db, text(row.account), provider),
    // An archive's word for the level held is not believed: unknown until the connect again reads it.
    held_json: null,
    yes: row.yes === "migrated" ? "migrated" : null,
    // Never live without a connect again from its account, which makes its own index record.
    index_source: null,
    index_made: null,
    repository_json: repository,
    created_at: stamp(row.created_at),
    updated_at: stamp(row.updated_at),
  };
}

/**
 * The row to insert for one row of the archive's dump, or null to leave it
 * out, taking along the links the import wrote for it. Every column the table
 * has is given, so nothing the archive adds reaches the table.
 */
export function admitRestoredMemorySpaceRow(
  db: DatabaseSync,
  row: Record<string, unknown>,
  orchestration?: DatabaseSync | null,
): Record<string, unknown> | null {
  const names = instanceSpaceNames(db, orchestration);
  const admitted = admittedRow(db, row, names);
  if (!admitted) {
    dropLinksOfLeftOut(db, row, names);
  }
  return admitted;
}
