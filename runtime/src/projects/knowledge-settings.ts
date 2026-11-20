import type { DatabaseSync } from "node:sqlite";
import { getPlayerOneDb } from "../player-one-db/database.js";
import {
  knowledgeSearchModeOf,
  passOnByDefault,
  searchModeCarried,
  type KnowledgeItemType,
  type KnowledgeSearchMode,
  type KnowledgeSetting,
} from "./knowledge-inheritance-rule.js";

/**
 * Data access for `project_knowledge_settings` (private-repo/1p/plans/projects/sections/07-project-parents.md
 * C1, C3). The table holds only exceptions to the defaults (pass on as
 * `passOnByDefault` says, which is off for the project's own default Workspace
 * and on for everything else; follow the level above): a missing row is the
 * defaults and a write that returns to them deletes the row. So a stored
 * `pass_on = 1` is the exception for a project's default Workspace and
 * `pass_on = 0` for every other item. A row holds its values outright, never
 * relative to the default, so it keeps its meaning when the project changes its
 * default Workspace. A stored `search_mode` is kept whatever the defaults: it
 * is the project's own choice, and `auto` is stored only where the item's
 * default is named (`knowledge-inheritance-update.ts`). `inherited_access`
 * never stores `manage`, because following the level above caps nothing.
 * Validation of item types and ids happens at the boundary
 * (`knowledge-item-ref.ts`); this module trusts its input.
 */

export type KnowledgeSettingRow = {
  projectId: string;
  itemType: KnowledgeItemType;
  itemId: string;
  passOn: boolean;
  inheritedAccess: "use" | "none" | null;
  /** `named`: connected, but searched only when a call names it; `auto`: searched automatically, said outright. Absent or null: the item's default. */
  searchMode?: KnowledgeSearchMode | null;
  updatedAt: string;
};

type Row = {
  project_id: string;
  item_type: string;
  item_id: string;
  pass_on: number;
  inherited_access: string | null;
  search_mode: string | null;
  updated_at: string;
};

const KNOWLEDGE_ITEM_TYPES: readonly KnowledgeItemType[] = ["memory", "workspace", "source"];

function parseItemType(value: string): KnowledgeItemType | null {
  return (KNOWLEDGE_ITEM_TYPES as readonly string[]).includes(value) ? (value as KnowledgeItemType) : null;
}

function parseInheritedAccess(value: string | null): "use" | "none" | null {
  return value === "use" || value === "none" ? value : null;
}

/** Settings for these projects, keyed by project id and then item id. */
export function readKnowledgeSettings(
  db: DatabaseSync,
  projectIds: readonly string[],
  itemType: KnowledgeItemType,
): Map<string, Map<string, KnowledgeSetting>> {
  const out = new Map<string, Map<string, KnowledgeSetting>>();
  if (projectIds.length === 0) {
    return out;
  }
  const placeholders = projectIds.map(() => "?").join(", ");
  const rows = db
    .prepare(
      `SELECT project_id, item_id, pass_on, inherited_access, search_mode FROM project_knowledge_settings
        WHERE item_type = ? AND project_id IN (${placeholders})`,
    )
    .all(itemType, ...projectIds) as Array<
    Pick<Row, "project_id" | "item_id" | "pass_on" | "inherited_access" | "search_mode">
  >;
  for (const row of rows) {
    const settings = out.get(row.project_id) ?? new Map<string, KnowledgeSetting>();
    settings.set(row.item_id, {
      passOn: row.pass_on !== 0,
      inheritedAccess: parseInheritedAccess(row.inherited_access),
      ...searchModeCarried(row.search_mode),
    });
    out.set(row.project_id, settings);
  }
  return out;
}

/** Each project's own default Workspace, which decides that item's pass-on default. */
export function readProjectDefaultWorkspaceIds(
  db: DatabaseSync,
  projectIds: readonly string[],
): Map<string, string | null> {
  if (projectIds.length === 0) {
    return new Map();
  }
  const placeholders = projectIds.map(() => "?").join(", ");
  const rows = db
    .prepare(`SELECT id, default_workspace_id FROM projects WHERE id IN (${placeholders})`)
    .all(...projectIds) as Array<{ id: string; default_workspace_id: string | null }>;
  return new Map(rows.map((row) => [row.id, row.default_workspace_id]));
}

/** What one project's setting for one item is when it has stored no row. */
function knowledgeSettingDefaults(
  db: DatabaseSync,
  projectId: string,
  itemType: KnowledgeItemType,
  itemId: string,
): KnowledgeSetting {
  const defaultWorkspaceId = readProjectDefaultWorkspaceIds(db, [projectId]).get(projectId) ?? null;
  return { passOn: passOnByDefault(itemType, itemId, defaultWorkspaceId), inheritedAccess: null };
}

/** One project's setting for one item, with the defaults filled in. */
export function readKnowledgeSetting(
  db: DatabaseSync,
  projectId: string,
  itemType: KnowledgeItemType,
  itemId: string,
): KnowledgeSetting {
  return (
    readKnowledgeSettings(db, [projectId], itemType).get(projectId)?.get(itemId) ??
    knowledgeSettingDefaults(db, projectId, itemType, itemId)
  );
}

/**
 * Change one project's setting for one item. Undefined fields keep their
 * stored value. The row is deleted when it is back at the defaults, so the
 * write is safe to repeat. Returns the setting as stored.
 */
export function setKnowledgeSetting(input: {
  projectId: string;
  itemType: KnowledgeItemType;
  itemId: string;
  passOn?: boolean;
  inheritedAccess?: "use" | "none" | null;
  /** `named` keeps the item connected but out of automatic search; `auto` says automatic outright; null returns it to its default. */
  searchMode?: KnowledgeSearchMode | null;
}): KnowledgeSetting {
  const db = getPlayerOneDb();
  const defaults = knowledgeSettingDefaults(db, input.projectId, input.itemType, input.itemId);
  const current =
    readKnowledgeSettings(db, [input.projectId], input.itemType).get(input.projectId)?.get(input.itemId) ?? defaults;
  const searchMode = input.searchMode === undefined ? (current.searchMode ?? null) : input.searchMode;
  const next: KnowledgeSetting = {
    passOn: input.passOn ?? current.passOn,
    inheritedAccess: input.inheritedAccess === undefined ? current.inheritedAccess : input.inheritedAccess,
    ...(searchMode ? { searchMode } : {}),
  };
  if (next.passOn === defaults.passOn && next.inheritedAccess === null && !next.searchMode) {
    db.prepare("DELETE FROM project_knowledge_settings WHERE project_id = ? AND item_type = ? AND item_id = ?").run(
      input.projectId,
      input.itemType,
      input.itemId,
    );
    return next;
  }
  db.prepare(
    `INSERT INTO project_knowledge_settings (project_id, item_type, item_id, pass_on, inherited_access, search_mode, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, item_type, item_id) DO UPDATE SET
       pass_on = excluded.pass_on,
       inherited_access = excluded.inherited_access,
       search_mode = excluded.search_mode,
       updated_at = excluded.updated_at`,
  ).run(
    input.projectId,
    input.itemType,
    input.itemId,
    next.passOn ? 1 : 0,
    next.inheritedAccess,
    next.searchMode ?? null,
    new Date().toISOString(),
  );
  return next;
}

/** Drop every project's setting for an item that no longer exists. */
export function deleteKnowledgeSettingsForItem(itemType: KnowledgeItemType, itemId: string): number {
  return Number(
    getPlayerOneDb()
      .prepare("DELETE FROM project_knowledge_settings WHERE item_type = ? AND item_id = ?")
      .run(itemType, itemId).changes ?? 0,
  );
}

/** Every stored setting, for the logical backup snapshot. */
export function exportKnowledgeSettings(db: DatabaseSync = getPlayerOneDb()): KnowledgeSettingRow[] {
  const rows = db
    .prepare(
      `SELECT project_id, item_type, item_id, pass_on, inherited_access, search_mode, updated_at
         FROM project_knowledge_settings
        ORDER BY project_id, item_type, item_id`,
    )
    .all() as Row[];
  return rows.flatMap((row) => {
    const itemType = parseItemType(row.item_type);
    return itemType
      ? [
          {
            projectId: row.project_id,
            itemType,
            itemId: row.item_id,
            passOn: row.pass_on !== 0,
            inheritedAccess: parseInheritedAccess(row.inherited_access),
            ...searchModeCarried(row.search_mode),
            updatedAt: row.updated_at,
          },
        ]
      : [];
  });
}

/**
 * Write restored or imported settings inside the caller's transaction, every
 * row as given: each was an exception where it was made. Whether a bare
 * `pass_on` is one depends on the project's default Workspace, which a
 * portable import sets only after the settings (`backup/import-run.ts`), so
 * judging it here would drop a default Workspace the operator switched on.
 */
export function insertKnowledgeSettings(db: DatabaseSync, rows: readonly KnowledgeSettingRow[]): void {
  const insert = db.prepare(
    `INSERT INTO project_knowledge_settings (project_id, item_type, item_id, pass_on, inherited_access, search_mode, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, item_type, item_id) DO UPDATE SET
       pass_on = excluded.pass_on,
       inherited_access = excluded.inherited_access,
       search_mode = excluded.search_mode,
       updated_at = excluded.updated_at`,
  );
  for (const row of rows) {
    insert.run(
      row.projectId,
      row.itemType,
      row.itemId,
      row.passOn ? 1 : 0,
      row.inheritedAccess,
      knowledgeSearchModeOf(row.searchMode),
      row.updatedAt,
    );
  }
}
