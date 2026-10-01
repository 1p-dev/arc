// Databases the `instance` packer carries: whole snapshots, and row dumps of
// the tables the census assigns to it.
//
// Everything here works on a PRIVATE copy made by `createSqliteSnapshot`
// (off the event loop), never on a live store, so no other writer can hold a
// lock here and the connection this module opens contends with nothing. The
// copy is read in pages of rows, yielding to the event loop between pages, so
// a large table does not stop the gateway.
//
// Without "Include secrets", every value read from a database is carried the
// way a chat transcript is (`pack-chats.ts`): a text value under a
// secret-named column becomes the sentinel, JSON in a text value has its
// secret-named values redacted, and a text value holding a credential's shape
// is masked the way the logs mask one, over every shape the token scan knows. References that name a secret without
// holding it (a vault item, a `${VAR}`) are kept.

import { createHash } from "node:crypto";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { compactSqliteFile } from "../easy-db/sqlite-snapshot.js";
import { yieldTick } from "./pack-types.js";
import { isSecretKey, isSecretReference, redactSecretValues, SECRET_SENTINEL } from "./redact.js";
import { hasTokenShape, maskTokenShapesInText } from "./token-scan.js";

/** Rows read per page before yielding to the event loop. */
const PAGE_ROWS = 500;

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

interface TableInfo {
  name: string;
  virtual: boolean;
}

function listTables(db: DatabaseSync): TableInfo[] {
  const rows = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as Array<{ name: string; sql: string | null }>;
  const virtualNames = rows.filter((row) => /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(row.sql ?? "")).map((row) => row.name);
  return rows.map((row) => ({
    name: row.name,
    // A virtual table and its shadow tables (`<name>_content`, `<name>_data`, ...)
    // are an index's internals; none of the databases carried whole has one.
    virtual: virtualNames.some((name) => row.name === name || row.name.startsWith(`${name}_`)),
  }));
}

/** The user tables of a database copy, for the census test and the snapshot scrub. */
export function listUserTables(path: string): string[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return listTables(db).map((table) => table.name);
  } finally {
    db.close();
  }
}

function tableColumns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as Array<{ name: string }>).map(
    (column) => column.name,
  );
}

function hasRowid(db: DatabaseSync, table: string): boolean {
  try {
    db.prepare(`SELECT rowid FROM ${quoteIdentifier(table)} LIMIT 0`).all();
    return true;
  } catch {
    return false;
  }
}

/** How many values a redaction masked for holding a credential's shape. */
export interface MaskTally {
  masked: number;
}

function maskText(value: string, tally?: MaskTally): string {
  if (!hasTokenShape(value)) {
    return value;
  }
  if (tally) {
    tally.masked += 1;
  }
  return maskTokenShapesInText(value);
}

function maskTokenShapes(value: unknown, tally?: MaskTally): unknown {
  if (typeof value === "string") {
    return maskText(value, tally);
  }
  if (Array.isArray(value)) {
    return value.map((item) => maskTokenShapes(item, tally));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, maskTokenShapes(item, tally)]));
  }
  return value;
}

/**
 * One text value from a database, as carried without secrets. JSON keeps its
 * formatting unless something in it was redacted.
 */
export function redactDatabaseText(value: string, tally?: MaskTally): string {
  const head = value.trimStart()[0];
  if (head === "{" || head === "[") {
    try {
      const parsed = JSON.parse(value) as unknown;
      const redacted = maskTokenShapes(redactSecretValues(parsed), tally);
      return JSON.stringify(redacted) === JSON.stringify(parsed) ? value : JSON.stringify(redacted);
    } catch {
      // Not JSON after all: treated as text below.
    }
  }
  return maskText(value, tally);
}

function redactCell(column: string, value: unknown, tally?: MaskTally): unknown {
  if (typeof value !== "string") {
    return value;
  }
  if (isSecretKey(column)) {
    return isSecretReference(value) ? value : SECRET_SENTINEL;
  }
  return redactDatabaseText(value, tally);
}

/**
 * Redacts a database copy in place for a secrets-off backup (see the header),
 * then compacts it off the event loop so no redacted value survives in a free
 * page, and leaves it in rollback-journal mode as one self-contained file.
 * Answers how many values were masked for holding a credential's shape.
 */
export async function redactDatabaseCopy(path: string): Promise<{ maskedValues: number }> {
  const tally: MaskTally = { masked: 0 };
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode = DELETE");
    db.exec("PRAGMA secure_delete = ON");
    for (const table of listTables(db)) {
      if (table.virtual || !hasRowid(db, table.name)) {
        continue;
      }
      const quotedTable = quoteIdentifier(table.name);
      const columns = tableColumns(db, table.name);
      const selectList = columns.map(quoteIdentifier).join(", ");
      const page = db.prepare(
        `SELECT rowid AS "__backup_rowid", ${selectList} FROM ${quotedTable} WHERE rowid > ? ORDER BY rowid LIMIT ?`,
      );
      const updateByColumn = new Map<string, StatementSync>();
      let after = Number.MIN_SAFE_INTEGER;
      for (;;) {
        const rows = page.all(after, PAGE_ROWS) as Array<Record<string, unknown>>;
        if (rows.length === 0) {
          break;
        }
        const updates: Array<{ rowid: number; column: string; value: unknown }> = [];
        for (const row of rows) {
          const rowid = Number(row.__backup_rowid);
          after = rowid;
          for (const column of columns) {
            const current = row[column];
            const next = redactCell(column, current, tally);
            if (next !== current) {
              updates.push({ rowid, column, value: next });
            }
          }
        }
        if (updates.length > 0) {
          db.exec("BEGIN");
          try {
            for (const update of updates) {
              let statement = updateByColumn.get(update.column);
              if (!statement) {
                statement = db.prepare(
                  `UPDATE ${quotedTable} SET ${quoteIdentifier(update.column)} = ? WHERE rowid = ?`,
                );
                updateByColumn.set(update.column, statement);
              }
              statement.run(update.value as string, update.rowid);
            }
            db.exec("COMMIT");
          } catch (error) {
            db.exec("ROLLBACK");
            throw error;
          }
        }
        await yieldTick();
      }
    }
  } finally {
    db.close();
  }
  await compactSqliteFile(path);
  return { maskedValues: tally.masked };
}

/** Rewrites a copy as one self-contained file (rollback-journal mode, compacted), for a snapshot carried as it is. */
export async function finishDatabaseCopy(path: string): Promise<void> {
  await compactSqliteFile(path);
}

/**
 * Columns whose value alone identifies a row: a one-column primary key or
 * UNIQUE index. A redacted value there would give every row the same key, and
 * the restore's INSERT OR REPLACE would keep only the last of them.
 */
function uniqueColumns(db: DatabaseSync, table: string): Set<string> {
  const unique = new Set<string>();
  const info = db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as Array<{ name: string; pk: number }>;
  const keyColumns = info.filter((column) => column.pk > 0);
  if (keyColumns.length === 1) {
    unique.add(keyColumns[0].name);
  }
  const indexes = db.prepare(`PRAGMA index_list(${quoteIdentifier(table)})`).all() as Array<{
    name: string;
    unique: number;
  }>;
  for (const index of indexes) {
    if (index.unique !== 1) {
      continue;
    }
    const indexed = db.prepare(`PRAGMA index_info(${quoteIdentifier(index.name)})`).all() as Array<{ name: string }>;
    if (indexed.length === 1 && indexed[0].name) {
      unique.add(indexed[0].name);
    }
  }
  return unique;
}

/** A JSON value for one cell: blobs as `{ "$base64": ... }`, everything else as it is. */
function encodeCell(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return { $base64: Buffer.from(value).toString("base64") };
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  return value;
}

/** What one row dump wrote. */
export interface RowDumpResult {
  columns: string[];
  rowCount: number;
  sha256: string;
  bytes: number;
  /** Values masked for holding a credential's shape (redacted dumps only). */
  maskedValues: number;
  /** Rows left out because redaction emptied the value that identifies them (redacted dumps only). */
  skippedRows: number;
}

/**
 * The JSON lines of one table (one object per row, keyed by column name; a
 * blob as `{ "$base64": ... }`), optionally filtered by the census's `WHERE`
 * expression, redacted unless `redact` is false, read a page at a time. A row
 * whose identifying value (see `uniqueColumns`) is redacted or masked is left
 * out: it could not be restored as itself, and would overwrite its neighbours.
 */
async function* tableRowLines(params: {
  db: DatabaseSync;
  table: string;
  filter: string | null;
  redact: boolean;
  tally: MaskTally & { skippedRows: number };
}): AsyncGenerator<string> {
  const { db, table, filter, redact, tally } = params;
  const columns = tableColumns(db, table);
  const quotedTable = quoteIdentifier(table);
  const selectList = columns.map(quoteIdentifier).join(", ");
  const where = filter ? `(${filter}) AND ` : "";
  const page = db.prepare(
    `SELECT rowid AS "__backup_rowid", ${selectList} FROM ${quotedTable} WHERE ${where}rowid > ? ORDER BY rowid LIMIT ?`,
  );
  const identifying = redact ? uniqueColumns(db, table) : new Set<string>();
  let after = Number.MIN_SAFE_INTEGER;
  for (;;) {
    const rows = page.all(after, PAGE_ROWS) as Array<Record<string, unknown>>;
    if (rows.length === 0) {
      break;
    }
    for (const row of rows) {
      after = Number(row.__backup_rowid);
      const record: Record<string, unknown> = {};
      let identityRedacted = false;
      for (const column of columns) {
        const value = redact ? redactCell(column, row[column], tally) : row[column];
        if (identifying.has(column) && value !== row[column]) {
          identityRedacted = true;
        }
        record[column] = encodeCell(value);
      }
      if (identityRedacted) {
        tally.skippedRows += 1;
        continue;
      }
      yield `${JSON.stringify(record)}\n`;
    }
    await yieldTick();
  }
}

/**
 * Writes one table of a database copy as JSON lines (`tableRowLines`) to
 * `destinationPath`, hashing them as they go.
 */
export async function dumpTableRows(params: {
  db: DatabaseSync;
  table: string;
  filter: string | null;
  destinationPath: string;
  redact: boolean;
}): Promise<RowDumpResult> {
  const { destinationPath } = params;
  const columns = tableColumns(params.db, params.table);
  const out = createWriteStream(destinationPath, { mode: 0o600 });
  const hash = createHash("sha256");
  const tally = { masked: 0, skippedRows: 0 };
  let rowCount = 0;
  let bytes = 0;
  try {
    for await (const line of tableRowLines({ ...params, tally })) {
      hash.update(line);
      bytes += Buffer.byteLength(line);
      rowCount += 1;
      if (!out.write(line)) {
        await once(out, "drain");
      }
    }
  } finally {
    out.end();
    await once(out, "close");
  }
  return {
    columns,
    rowCount,
    sha256: hash.digest("hex"),
    bytes,
    maskedValues: tally.masked,
    skippedRows: tally.skippedRows,
  };
}

/**
 * What `dumpTableRows` would write for one table, measured and not written:
 * the same lines, counted. An estimate reads the live database this way, a
 * page at a time.
 */
export async function measureTableRows(params: {
  db: DatabaseSync;
  table: string;
  filter: string | null;
  redact: boolean;
}): Promise<{ columns: string[]; rowCount: number; bytes: number }> {
  const columns = tableColumns(params.db, params.table);
  const tally = { masked: 0, skippedRows: 0 };
  let rowCount = 0;
  let bytes = 0;
  for await (const line of tableRowLines({ ...params, tally })) {
    bytes += Buffer.byteLength(line);
    rowCount += 1;
  }
  return { columns, rowCount, bytes };
}

/** Opens a database copy read-only for row dumps. */
export function openDatabaseCopy(path: string): DatabaseSync {
  return new DatabaseSync(path, { readOnly: true });
}
