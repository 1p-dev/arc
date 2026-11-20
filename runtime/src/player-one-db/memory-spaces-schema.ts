import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { memoryConnectionOf, type MemoryConnection } from "../memory-providers/accounts/connection.js";
import { FOLD_CLOUD_ID } from "../memory-providers/fold-cloud/declares.js";
import { levelAtLeast } from "../memory-providers/space-facts.js";
import { providerIdOfSource } from "../memory-providers/space-providers.js";
import type { MemoryProviderId } from "../memory-providers/types.js";

const log = createSubsystemLogger("db");

/**
 * The one registry of memory spaces in 1p.db (private-repo/1p/plans/
 * memory-space-providers/sections/10-one-registry-of-memory-spaces.md). Called
 * from `migratePlayerOneDb`, the one migration owner, on every open, after the
 * Fold source identity columns it reads. `memory-space-registry/store.ts` is the
 * only module that reads or writes the table.
 *
 * A row is one memory space of any kind. `id` is its registry id, the id every
 * project link, every-project link and search setting names it by: for the
 * instance's own space its `memory_id`, otherwise an id minted here. Its
 * identity is `provider` and `space_id`, the id that provider gives it, and the
 * unique index holds a space connected once. `kind` is `instance` (made on the
 * instance; its files, guides and sleep stay in orchestration.db's
 * `memory_systems`) or `connected` (from a memory account). For a connected
 * space, `account` is the memory account, `held_json` what the account held on
 * it when it was connected (its level, who pays), `yes` the migration card's yes,
 * and `index_source` the Fold source that is its provider's own index record.
 * `index_made` is the id of the index the instance itself created for the
 * space: only that index is ever deleted from here. `repository` is the third
 * kind, a Fold Community project that indexes a git repository, connected from
 * its account like `connected`. The columns added after the table was first
 * built (`ADDED_COLUMNS`) are added by `ALTER TABLE` where they are missing,
 * on a fresh database as on one an older build made. None of the text
 * columns is a CHECK on its values, so a later image can add a kind without a
 * rebuild.
 *
 * The step that moves connected memories in runs on every open and is
 * idempotent on its own: it reads only Fold sources whose config still carries
 * a memory connection, and deletes that connection in the same transaction.
 */
export function ensureMemorySpacesSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_spaces (
      id            TEXT PRIMARY KEY CHECK (length(id) > 0),
      kind          TEXT NOT NULL CHECK (length(kind) > 0),
      provider      TEXT NOT NULL CHECK (length(provider) > 0),
      space_id      TEXT NOT NULL CHECK (length(space_id) > 0),
      title         TEXT,
      account       TEXT,
      held_json     TEXT,
      yes           TEXT,
      index_source  TEXT,
      index_made    TEXT,
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL
    )
  `);
  addLaterColumns(db);
  // A space is connected once: one row for each provider and space id.
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_spaces_identity ON memory_spaces(provider, space_id)");
  // A Fold source is the index record of one space at most.
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_spaces_index_source ON memory_spaces(index_source) WHERE index_source IS NOT NULL",
  );
  moveConnectedMemories(db);
}

/**
 * The columns added after the table was first built, each nullable, so a row
 * without one reads as it did before.
 *
 * - `repository_json`: the git repository a repository space indexes
 *   (`{ owner, repo, branch }`).
 * - What a space is called and what it holds, as its provider last said
 *   (Frank, 2026-11-20: descriptions decide where memories are filed, so every
 *   space has a real one): `title_from` says where the title came from
 *   (`provider`, or `local` for an override set here), `provider_title` the
 *   provider's own title, kept while a local one is shown so clearing the
 *   local one goes back to it (Frank, 2026-11-20), `description` the text
 *   a save and a search choose by, `description_from` where it came from
 *   (`provider`, `guide` or `built`, `memory-space-registry/describe.ts`), and
 *   `described_at` when it was read. A row without them reads as never
 *   described.
 */
const ADDED_COLUMNS = [
  ["repository_json", "TEXT"],
  ["title_from", "TEXT"],
  ["provider_title", "TEXT"],
  ["description", "TEXT"],
  ["description_from", "TEXT"],
  ["described_at", "INTEGER"],
] as const;

function addLaterColumns(db: DatabaseSync): void {
  const present = new Set(
    (db.prepare("PRAGMA table_info(memory_spaces)").all() as Array<{ name: string }>).map((column) => column.name),
  );
  for (const [name, type] of ADDED_COLUMNS) {
    if (!present.has(name)) {
      db.exec(`ALTER TABLE memory_spaces ADD COLUMN ${name} ${type}`);
    }
  }
}

type SourceRow = {
  id: string;
  name: string;
  config_json: string;
  fold_project_id: string | null;
  created_at: string;
};

function parsedConfig(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** One old connection, read: its source, its config without the connection, and whether its account is here. */
type OldConnection = {
  row: SourceRow;
  rest: Record<string, unknown>;
  connection: MemoryConnection | null;
  spaceId: string | null;
  provider: MemoryProviderId;
  accountHere: boolean;
};

function readOld(db: DatabaseSync, row: SourceRow): OldConnection | null {
  const config = parsedConfig(row.config_json);
  if (!config) {
    return null;
  }
  const { memory: _moved, ...rest } = config;
  const connection = memoryConnectionOf(config);
  const typed = row.fold_project_id?.trim() || (typeof config.projectId === "string" ? config.projectId.trim() : "");
  const accountHere =
    connection !== null &&
    db.prepare("SELECT 1 FROM memory_accounts WHERE id = ?").get(connection.account) !== undefined;
  return {
    row,
    rest,
    connection,
    // A provider's ids are lower-case, and the registry compares them so.
    spaceId: typed ? typed.toLowerCase() : null,
    provider: providerIdOfSource({ config }),
    accountHere,
  };
}

/**
 * Moves every memory connected from an account out of its Fold source and into
 * the registry, with its links, in one transaction (Frank, 2026-11-20: there
 * are no rollbacks, so the old copies go in the same step). Its project edges
 * become memory links, its every-project flag a Global link, its search
 * settings memory settings, all by the new registry id. Access `use` stays
 * `use`, and `update` becomes `manage` only within the cap the attach path
 * applies (`memory-space-registry/access-cap.ts`), so the migration never
 * grants a save the attach path would refuse. A space the registry already
 * holds, by its provider and id, keeps that row.
 *
 * Two sources that reach one space become one memory: the one whose account is
 * here, else the first connected, keeps the row, and the line
 * `evt=memory_spaces_migration_kept` records which account was kept and why.
 * The other's places join it without changing a link it already has, and its
 * source stays a plain one, which the memory's card lists as doubling it.
 *
 * An account that is not here is never copied onto the row: the memory keeps
 * its index record and its places, and is listed as "connect again" until it
 * is connected from an account here, rather than lost.
 */
function moveConnectedMemories(db: DatabaseSync): void {
  const rows = db
    .prepare(
      `SELECT id, name, config_json, fold_project_id, created_at FROM fold_sources
        WHERE json_valid(config_json) AND json_type(config_json, '$.memory') = 'object'
        ORDER BY created_at, id`,
    )
    .all() as SourceRow[];
  if (rows.length === 0) {
    return;
  }
  const now = Date.now();
  const iso = new Date(now).toISOString();
  db.exec("BEGIN IMMEDIATE");
  try {
    const old = rows.flatMap((row) => readOld(db, row) ?? []);
    // One whose account is here first, then the first connected.
    const ordered = [...old.filter((entry) => entry.accountHere), ...old.filter((entry) => !entry.accountHere)];
    for (const entry of ordered) {
      moveOne(db, entry, now, iso);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * The access the attach path would give, frozen as of 2026-11-20 so this
 * migration does not load the providers: Fold takes saves where
 * the account holds Contributor or above and says so, and a memory added from
 * a Fold Community account takes none (`accounts`' `added.takesSaves`).
 */
function cappedAccess(provider: MemoryProviderId, connection: MemoryConnection): "use" | "manage" {
  if (connection.access !== "update" || provider !== FOLD_CLOUD_ID) {
    return "use";
  }
  const level = connection.held?.level;
  return level && levelAtLeast(level, "contribute") ? "manage" : "use";
}

function moveOne(db: DatabaseSync, entry: OldConnection, now: number, iso: string): void {
  const { row, rest, connection, spaceId, provider } = entry;
  // The old copy goes whatever happens to it: a connection that cannot be read,
  // or has no space, could only ever have read as a plain source.
  db.prepare("UPDATE fold_sources SET config_json = ?, updated_at = ? WHERE id = ?").run(
    JSON.stringify(rest),
    iso,
    row.id,
  );
  if (!connection || !spaceId) {
    return;
  }
  const existing = db
    .prepare("SELECT id, account, index_source FROM memory_spaces WHERE provider = ? AND space_id = ?")
    .get(provider, spaceId) as { id: string; account: string | null; index_source: string | null } | undefined;
  const id = existing?.id ?? randomUUID();
  if (!existing) {
    db.prepare(
      `INSERT INTO memory_spaces
         (id, kind, provider, space_id, title, account, held_json, yes, index_source, created_at, updated_at)
       VALUES (?, 'connected', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      provider,
      spaceId,
      row.name,
      entry.accountHere ? connection.account : null,
      connection.held ? JSON.stringify(connection.held) : null,
      connection.yes ?? null,
      row.id,
      now,
      now,
    );
  } else if (existing.index_source !== row.id) {
    log.info(
      `evt=memory_spaces_migration_kept memory=${id} kept_account=${existing.account ?? "none"} ` +
        `kept_source=${existing.index_source ?? "none"} other_account=${connection.account} other_source=${row.id} ` +
        `reason=${existing.account ? "its account is here and it was connected first" : "it was connected first"}`,
    );
  }
  const access = cappedAccess(provider, connection);
  // search-scope-allow: the migration moves a connected memory's source edges into memory links; it decides no search.
  const edgeQuery = db.prepare("SELECT project_id, created_at FROM project_fold_sources WHERE source_id = ?");
  const edges = edgeQuery.all(row.id) as Array<{ project_id: string; created_at: string }>;
  // A link the memory already has, from a source moved before this one, is kept as it is.
  const link = db.prepare(
    `INSERT INTO project_links (project_id, entity_type, entity_id, created_at, access)
     VALUES (?, 'memory', ?, ?, ?)
     ON CONFLICT(project_id, entity_type, entity_id) DO NOTHING`,
  );
  for (const edge of edges) {
    link.run(edge.project_id, id, edge.created_at || iso, access);
  }
  // search-scope-allow: the old copy of those edges, deleted in the same step.
  db.prepare("DELETE FROM project_fold_sources WHERE source_id = ?").run(row.id);
  if (connection.everyProject) {
    db.prepare(
      `INSERT INTO global_links (entity_type, entity_id, access, created_at, updated_at)
       VALUES ('memory', ?, ?, ?, ?)
       ON CONFLICT(entity_type, entity_id) DO NOTHING`,
    ).run(id, access, iso, iso);
  }
  moveSettings(db, row.id, id);
}

/** The source's search and inheritance settings, renamed to the memory's; a memory row already there wins. */
function moveSettings(db: DatabaseSync, sourceId: string, memoryId: string): void {
  db.prepare(
    `INSERT OR IGNORE INTO project_knowledge_settings
       (project_id, item_type, item_id, pass_on, inherited_access, updated_at, search_mode)
     SELECT project_id, 'memory', ?, pass_on, inherited_access, updated_at, search_mode
       FROM project_knowledge_settings WHERE item_type = 'source' AND item_id = ?`,
  ).run(memoryId, sourceId);
  db.prepare("DELETE FROM project_knowledge_settings WHERE item_type = 'source' AND item_id = ?").run(sourceId);
}
