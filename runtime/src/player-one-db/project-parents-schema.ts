import type { DatabaseSync } from "node:sqlite";
import { createSubsystemLogger } from "../logging/subsystem.js";

const log = createSubsystemLogger("db");

/**
 * Project parents in 1p.db (schema version 59; planning/projects/project-parents.md
 * C1). Called once from `migratePlayerOneDb`, the one migration owner, after
 * `ensureProjectLinkAccessColumn`; a sibling module only because `schema.ts` is
 * past any size a reader holds. `schema.ts`'s `CREATE TABLE projects` is not
 * edited, so a fresh database and a migrated one take the same path here.
 *
 * `projects.parent_id` is NULL for a top-level project. It has no `ON DELETE`
 * action and no `RESTRICT`: `restoreProjectsBackupState` deletes every project
 * in one statement, which `RESTRICT` would refuse, while the default
 * `NO ACTION` is checked at the end of that statement. The tree's rules (one
 * parent, three levels, no cycles, Default Project outside the tree) are not
 * CHECKs: they live in one owner, `projects/ancestry.ts`, the only module that
 * reads or writes the column.
 *
 * `project_knowledge_settings` holds only the exceptions to the inheritance
 * defaults (pass on, except the project's own default Workspace, as
 * `passOnByDefault` in `projects/knowledge-inheritance-rule.ts` says; follow the
 * level above), for a project's own items and for items it inherits, of all
 * three kinds. Every write names `pass_on`, so the column default decides
 * nothing. `inherited_access` never stores `manage`: following the level above
 * caps nothing. `search_mode` is `named` (searched only when a call names the
 * item), `auto` (searched automatically, said outright, which a repository
 * space needs, since it is searched only when named until a project switches
 * it) or NULL, the item's default (`projects/knowledge-inheritance.ts`).
 *
 * Each step is idempotent on its own, so a boot that dies between them repeats
 * only what is missing.
 */
export function ensureProjectParentsSchema(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(projects)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "parent_id")) {
    db.exec("ALTER TABLE projects ADD COLUMN parent_id TEXT REFERENCES projects(id)");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_projects_parent ON projects(parent_id)");
  if (settingsTableSql(db) !== null && !allowsAutoSearchMode(db)) {
    rebuildSettingsForAutoSearchMode(db);
  }
  db.exec(`CREATE TABLE IF NOT EXISTS project_knowledge_settings (${SETTINGS_COLUMNS})`);
  // Added after the table, so a database created before it gains the column here.
  const settingColumns = db.prepare("PRAGMA table_info(project_knowledge_settings)").all() as Array<{ name: string }>;
  if (!settingColumns.some((column) => column.name === "search_mode")) {
    db.exec(`ALTER TABLE project_knowledge_settings ADD COLUMN ${SEARCH_MODE_COLUMN}`);
  }
}

const SEARCH_MODE_COLUMN = "search_mode TEXT CHECK (search_mode IN ('named', 'auto'))";

const SETTINGS_COLUMNS = `
      project_id       TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      item_type        TEXT NOT NULL CHECK (item_type IN ('memory', 'workspace', 'source')),
      item_id          TEXT NOT NULL,
      pass_on          INTEGER NOT NULL DEFAULT 1 CHECK (pass_on IN (0, 1)),
      inherited_access TEXT CHECK (inherited_access IN ('use', 'none')),
      updated_at       TEXT NOT NULL,
      ${SEARCH_MODE_COLUMN},
      PRIMARY KEY (project_id, item_type, item_id)
`;

/** The columns a table made before `auto` holds, in the order the copy names them. */
const COPIED_COLUMNS = "project_id, item_type, item_id, pass_on, inherited_access, updated_at, search_mode";

function settingsTableSql(db: DatabaseSync): string | null {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'project_knowledge_settings'")
    .get() as { sql?: string } | undefined;
  return row?.sql ?? null;
}

/**
 * Whether the table may store `auto`: it has no `search_mode` yet (the column
 * is then added with the CHECK that allows it), or its CHECK names `auto`.
 * SQLite keeps a table's text as written, so this reads it there.
 */
function allowsAutoSearchMode(db: DatabaseSync): boolean {
  const sql = settingsTableSql(db) ?? "";
  return !/\bsearch_mode\b/.test(sql) || /search_mode\s+IN\s*\([^)]*'auto'/i.test(sql);
}

/**
 * SQLite cannot change a column's CHECK, so a table made when `search_mode`
 * allowed only `named` is rebuilt once, in one transaction, every row copied
 * whole. A row whose project is gone (written while foreign keys were off)
 * cannot enter a table that holds its key and is read by nothing, so it is
 * left out and counted, rather than failing the boot. Nothing references this
 * table, so dropping it cascades nowhere.
 */
function rebuildSettingsForAutoSearchMode(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("DROP TABLE IF EXISTS project_knowledge_settings_next");
    db.exec(`CREATE TABLE project_knowledge_settings_next (${SETTINGS_COLUMNS})`);
    db.exec(
      `INSERT INTO project_knowledge_settings_next (${COPIED_COLUMNS})
       SELECT ${COPIED_COLUMNS} FROM project_knowledge_settings
        WHERE project_id IN (SELECT id FROM projects)`,
    );
    const count = (table: string) =>
      Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
    const before = count("project_knowledge_settings");
    const rows = count("project_knowledge_settings_next");
    db.exec("DROP TABLE project_knowledge_settings");
    db.exec("ALTER TABLE project_knowledge_settings_next RENAME TO project_knowledge_settings");
    db.exec("COMMIT");
    log.info(
      `evt=project-knowledge-settings-rebuilt rows=${rows}${before > rows ? ` skipped=${before - rows}` : ""} reason=search-mode-auto`,
    );
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
