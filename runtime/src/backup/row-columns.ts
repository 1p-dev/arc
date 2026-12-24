// The columns an archived row is written by. Both writers of archived rows
// (`upsertRow` in apply-entities.ts and the contact writer in
// apply-knowledge.ts) name their columns through here.

import type { DatabaseSync } from "node:sqlite";
import { quoteIdentifier } from "./instance-databases.js";

/** The longest field name a refusal repeats, in characters. */
const MAX_NAMED_FIELD = 60;

/** The table's column names, spelled as its schema spells them. */
export function tableColumnNames(db: DatabaseSync, table: string): ReadonlySet<string> {
  const rows = db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

/**
 * The row's fields as quoted column names, in the row's order. Throws on a
 * field that is not one of the table's columns, spelling and case included: the
 * appliers read and set a row's fields by the schema's spelling.
 */
export function quotedRowColumns(table: string, row: Record<string, unknown>, columns: ReadonlySet<string>): string[] {
  return Object.keys(row).map((field) => {
    if (!columns.has(field)) {
      throw new Error(
        `the backup's ${table} row has a field that is not a column: ${JSON.stringify(field.slice(0, MAX_NAMED_FIELD))}`,
      );
    }
    return quoteIdentifier(field);
  });
}
