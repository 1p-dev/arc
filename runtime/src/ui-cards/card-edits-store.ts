import type { DatabaseSync } from "node:sqlite";

/**
 * What the person has typed into an open card and not yet sent (private-repo task card-edits-reach-the-agent):
 * one row per card, beside `ui_instances` in 1p.db, written by `ui.cards.saveValues` as they type and read by the
 * agent through `ui_update { read: true }` (`card-edits.ts`).
 *
 * A row belongs to the card's round and revision it was typed on. When the agent changes the card (a new revision) or
 * it is reopened (a new round), what was typed into the earlier one is void, as the browser's own draft is
 * (`ui/src/components/ui-cards/host/draft.ts`): the row is read as no edits and the next save replaces it. `seen` is
 * what the agent last read of the fields (null: what it drew); `noted` the fields the last notice to the agent named,
 * so a run of saves to one field tells it once.
 *
 * Not carried by a backup (census `leave`): a restored card starts from the values it drew. Rows untouched for
 * {@link CARD_EDITS_RETENTION_MS} are dropped at install.
 */

export const UI_CARD_EDITS_TABLE = "ui_card_edits";

/** How long a card's typed values are kept after the last save: a card nobody has touched in a month is history. */
export const CARD_EDITS_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export const UI_CARD_EDITS_DDL = `
  CREATE TABLE IF NOT EXISTS ${UI_CARD_EDITS_TABLE} (
    ui_id TEXT PRIMARY KEY,
    round INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    values_json TEXT NOT NULL,
    seen_json TEXT,
    noted_json TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL
  );
`;

export type CardEdits = {
  uiId: string;
  round: number;
  revision: number;
  /** The person's values, by field key (its path without the slash), as the press carries them. */
  values: Record<string, unknown>;
  /** What the agent last read, by field key; null when it has read nothing since it drew the card. */
  seen: Record<string, unknown> | null;
  /** The field keys the last notice to the agent named. */
  noted: string[];
  updatedAt: string;
};

export type CardEditsStore = {
  /** The card's row, whatever round and revision it was typed on, or null. */
  get(uiId: string): CardEdits | null;
  put(edits: CardEdits): void;
  /** Drop rows last written before this time; returns how many went. */
  prune(beforeIso: string): number;
};

type Row = {
  ui_id: string;
  round: number;
  revision: number;
  values_json: string;
  seen_json: string | null;
  noted_json: string;
  updated_at: string;
};

function parseRecord(json: string | null): Record<string, unknown> | null {
  if (!json) {
    return null;
  }
  try {
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function parseKeys(json: string): string[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? parsed.filter((key): key is string => typeof key === "string") : [];
  } catch {
    return [];
  }
}

export function createCardEditsStore(params: { db: DatabaseSync }): CardEditsStore {
  const { db } = params;
  db.exec(UI_CARD_EDITS_DDL);
  const select = db.prepare(
    `SELECT ui_id, round, revision, values_json, seen_json, noted_json, updated_at FROM ${UI_CARD_EDITS_TABLE} WHERE ui_id = ?`,
  );
  const upsert = db.prepare(
    `INSERT INTO ${UI_CARD_EDITS_TABLE} (ui_id, round, revision, values_json, seen_json, noted_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(ui_id) DO UPDATE SET round = excluded.round, revision = excluded.revision,
       values_json = excluded.values_json, seen_json = excluded.seen_json, noted_json = excluded.noted_json,
       updated_at = excluded.updated_at`,
  );
  const pruneRows = db.prepare(`DELETE FROM ${UI_CARD_EDITS_TABLE} WHERE updated_at < ?`);
  return {
    get(uiId) {
      const row = select.get(uiId) as Row | undefined;
      if (!row) {
        return null;
      }
      return {
        uiId: row.ui_id,
        round: row.round,
        revision: row.revision,
        values: parseRecord(row.values_json) ?? {},
        seen: parseRecord(row.seen_json),
        noted: parseKeys(row.noted_json),
        updatedAt: row.updated_at,
      };
    },
    put(edits) {
      upsert.run(
        edits.uiId,
        edits.round,
        edits.revision,
        JSON.stringify(edits.values),
        edits.seen ? JSON.stringify(edits.seen) : null,
        JSON.stringify(edits.noted),
        edits.updatedAt,
      );
    },
    prune(beforeIso) {
      return Number(pruneRows.run(beforeIso).changes);
    },
  };
}
