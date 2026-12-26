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
import { basename } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { REPLACED_HARNESS_SETTINGS_PREFIX } from "../agents/routing/replaced-harness-settings.js";
import { compactSqliteFile } from "../player-one-db/sqlite-snapshot.js";
import { yieldTurnIfDue } from "../shared/event-loop-turns.js";
import { yieldTick } from "./pack-types.js";
import { isSecretKey, isSecretReference, redactSecretValues, SECRET_SENTINEL } from "./redact.js";
import { hasTokenShape, maskTokenShapesInText } from "./token-scan.js";

/** Rows read per page before yielding to the event loop. */
const PAGE_ROWS = 500;

export function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

interface TableInfo {
  name: string;
  virtual: boolean;
}

function listTables(db: DatabaseSync): TableInfo[] {
  const rows = db
    .prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) <> 'sqlite_' ORDER BY name",
    )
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

/**
 * Binary columns known to hold no secret, as `table.column`: a BLOB there is
 * carried as it is. None of the databases a backup carries has one today; a
 * binary BLOB anywhere else makes its table a secret (`BinaryCellError`).
 */
const KNOWN_NON_SECRET_BINARY_COLUMNS: ReadonlySet<string> = new Set<string>();

/** A table holds a BLOB that is not text in a column not known to be harmless: carried only with secrets. */
export class BinaryCellError extends Error {
  constructor(
    readonly table: string,
    readonly column: string,
  ) {
    super(`backup: ${table}.${column} holds binary data a backup without secrets cannot vouch for`);
    this.name = "BinaryCellError";
  }
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

/** A BLOB's text, when its bytes are UTF-8 text; null for binary. */
function blobText(value: Uint8Array): string | null {
  if (value.includes(0)) {
    return null;
  }
  try {
    return UTF8.decode(value);
  } catch {
    return null;
  }
}

function redactCell(table: string, column: string, value: unknown, tally?: MaskTally): unknown {
  if (value instanceof Uint8Array) {
    // A BLOB that is text is scrubbed like text and stays a BLOB; one that is
    // not cannot be read for a credential, so its table is not carried.
    const text = blobText(value);
    if (text === null) {
      if (KNOWN_NON_SECRET_BINARY_COLUMNS.has(`${table}.${column}`)) {
        return value;
      }
      throw new BinaryCellError(table, column);
    }
    const redacted = redactCell(table, column, text, tally) as string;
    return redacted === text ? value : Buffer.from(redacted, "utf8");
  }
  if (typeof value !== "string") {
    return value;
  }
  if (isSecretKey(column)) {
    return isSecretReference(value) ? value : SECRET_SENTINEL;
  }
  return redactDatabaseText(value, tally);
}

/** A table of a database copy as `pragma_table_list` sees it. */
interface ListedTable {
  name: string;
  type: "table" | "virtual" | "shadow" | "view";
  withoutRowid: boolean;
  sql: string;
}

function listedTables(db: DatabaseSync): ListedTable[] {
  const rows = db
    .prepare(
      `SELECT l.name AS name, l.type AS type, l.wr AS wr, coalesce(m.sql, '') AS sql
         FROM pragma_table_list AS l LEFT JOIN sqlite_master AS m ON m.name = l.name
        WHERE l.schema = 'main' AND substr(l.name, 1, 7) <> 'sqlite_' ORDER BY l.name`,
    )
    .all() as Array<{ name: string; type: ListedTable["type"]; wr: number; sql: string }>;
  return rows.map((row) => ({ name: row.name, type: row.type, withoutRowid: row.wr === 1, sql: row.sql }));
}

/** An FTS table whose index can be rebuilt from what it was built from: its own content table, or an external one. */
function rebuildableFts(table: ListedTable): boolean {
  return /\busing\s+fts[345]\b/i.test(table.sql) && !/\bcontent\s*=\s*(''|"")/i.test(table.sql);
}

/**
 * An FTS index's own content table and the names its columns stand for:
 * FTS5 keeps column `c0` for the index's first column, FTS3 and FTS4 `c0body`
 * for a first column `body`.
 */
function ftsContentNames(db: DatabaseSync, table: ListedTable): { content: string; names: Map<string, string> } {
  const declared = tableColumns(db, table.name);
  const fts5 = /\busing\s+fts5\b/i.test(table.sql);
  const names = new Map(declared.map((column, index) => [fts5 ? `c${index}` : `c${index}${column}`, column]));
  return { content: `${table.name}_content`, names };
}

/** The primary key columns of a table, in key order. */
function primaryKeyColumns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as Array<{ name: string; pk: number }>)
    .filter((column) => column.pk > 0)
    .toSorted((a, b) => a.pk - b.pk)
    .map((column) => column.name);
}

/**
 * Scrubs every cell of one table in place, a page at a time: by rowid, or for
 * a WITHOUT ROWID table by its primary key. A row whose key itself would be
 * redacted is deleted (it could not be restored as itself). A binary BLOB not
 * known to be harmless throws `BinaryCellError`. `names` gives a column the
 * name it is redacted under (an FTS content table's `c0` is its index's first
 * column).
 */
async function scrubTable(
  db: DatabaseSync,
  table: ListedTable,
  tally: MaskTally,
  names: ReadonlyMap<string, string> = new Map(),
): Promise<void> {
  const quotedTable = quoteIdentifier(table.name);
  const columns = tableColumns(db, table.name);
  const selectList = columns.map(quoteIdentifier).join(", ");
  const key = table.withoutRowid ? primaryKeyColumns(db, table.name) : ["rowid"];
  const keyColumns = new Set(key);
  const keyWhere = key.map((column) => `${column === "rowid" ? "rowid" : quoteIdentifier(column)} = ?`).join(" AND ");
  const page = table.withoutRowid
    ? db.prepare(
        `SELECT ${selectList} FROM ${quotedTable} ORDER BY ${key.map(quoteIdentifier).join(", ")} LIMIT ? OFFSET ?`,
      )
    : db.prepare(
        `SELECT rowid AS "__backup_rowid", ${selectList} FROM ${quotedTable} WHERE rowid > ? ORDER BY rowid LIMIT ?`,
      );
  const remove = db.prepare(`DELETE FROM ${quotedTable} WHERE ${keyWhere}`);
  const updateByColumn = new Map<string, StatementSync>();
  let after = Number.MIN_SAFE_INTEGER;
  let offset = 0;
  for (;;) {
    const rows = (table.withoutRowid ? page.all(PAGE_ROWS, offset) : page.all(after, PAGE_ROWS)) as Array<
      Record<string, unknown>
    >;
    if (rows.length === 0) {
      break;
    }
    const updates: Array<{ keyValues: unknown[]; column: string; value: unknown }> = [];
    const deletes: unknown[][] = [];
    for (const row of rows) {
      const keyValues = key.map((column) => (column === "rowid" ? row.__backup_rowid : row[column]));
      if (!table.withoutRowid) {
        after = Number(row.__backup_rowid);
      }
      let keyChanged = false;
      const changes: Array<{ column: string; value: unknown }> = [];
      for (const column of columns) {
        const current = row[column];
        const next = redactCell(table.name, names.get(column) ?? column, current, tally);
        if (next !== current) {
          if (keyColumns.has(column)) {
            keyChanged = true;
          }
          changes.push({ column, value: next });
        }
      }
      if (keyChanged) {
        deletes.push(keyValues);
      } else {
        updates.push(...changes.map((change) => ({ keyValues, ...change })));
      }
    }
    offset += rows.length - deletes.length;
    if (updates.length > 0 || deletes.length > 0) {
      db.exec("BEGIN");
      try {
        for (const update of updates) {
          let statement = updateByColumn.get(update.column);
          if (!statement) {
            statement = db.prepare(`UPDATE ${quotedTable} SET ${quoteIdentifier(update.column)} = ? WHERE ${keyWhere}`);
            updateByColumn.set(update.column, statement);
          }
          statement.run(update.value as string, ...(update.keyValues as Array<string | number>));
        }
        for (const keyValues of deletes) {
          remove.run(...(keyValues as Array<string | number>));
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

/** Rebuilds an FTS index from its content; false when it cannot be (an external content table that is gone). */
function rebuildIndex(db: DatabaseSync, table: string): boolean {
  try {
    db.exec(`INSERT INTO ${quoteIdentifier(table)}(${quoteIdentifier(table)}) VALUES ('rebuild')`);
    return true;
  } catch {
    return false;
  }
}

/** What a scrub left out of a database copy: tables it emptied or dropped, and triggers it did not put back, each with why. */
export interface ScrubResult {
  maskedValues: number;
  leftOut: Array<{ what: "table" | "trigger"; table: string; reason: string }>;
}

/**
 * The statistics tables that keep sample rows of an index (`ANALYZE` with
 * STAT4, or STAT3 before it): their samples are column values, which a
 * scrub cannot reach. Node's SQLite builds without them today.
 */
const SAMPLE_STAT_TABLES: ReadonlySet<string> = new Set(["sqlite_stat3", "sqlite_stat4"]);

/** A copy keeping index samples cannot be scrubbed: refused, naming the table. */
function refuseSampleStats(db: DatabaseSync, path: string): void {
  const found = (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
  ).find((row) => SAMPLE_STAT_TABLES.has(row.name.toLowerCase()));
  if (found) {
    throw new Error(
      `backup: ${basename(path)} keeps index samples (${found.name}), which hold column values a backup without secrets cannot scrub`,
    );
  }
}

/** True when a trigger's SQL names `table`, quoted or not: the name with no identifier character either side. */
function mentions(sql: string, table: string): boolean {
  const name = table.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  return new RegExp(`(^|[^A-Za-z0-9_$])${name}([^A-Za-z0-9_$]|$)`, "i").test(sql);
}

/**
 * Redacts a database copy in place for a secrets-off backup (see the header),
 * then compacts it off the event loop so no redacted value survives in a free
 * page, and leaves it in rollback-journal mode as one self-contained file.
 *
 * Every ordinary table is scrubbed, WITHOUT ROWID ones included, and so is the
 * content table an FTS index keeps its text in; each FTS index is then rebuilt
 * from what it was built from, so no term of a redacted value survives in it.
 * A virtual table that cannot be rebuilt (a contentless FTS, another module)
 * is dropped with its shadow tables, and a table holding a binary BLOB that is
 * not known to be harmless is emptied: both are listed as left out. The
 * store's own schema code makes either again, empty, when the restored copy
 * first opens.
 */
export async function redactDatabaseCopy(path: string): Promise<ScrubResult> {
  const tally: MaskTally = { masked: 0 };
  const leftOut: ScrubResult["leftOut"] = [];
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode = DELETE");
    db.exec("PRAGMA secure_delete = ON");
    refuseSampleStats(db, path);
    // No trigger fires while the copy is scrubbed: one could copy a value
    // not yet scrubbed into a table already scrubbed. They are put back after.
    const triggers = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND sql IS NOT NULL ORDER BY name")
      .all() as Array<{ name: string; sql: string }>;
    for (const trigger of triggers) {
      db.exec(`DROP TRIGGER ${quoteIdentifier(trigger.name)}`);
    }
    const dropped: string[] = [];
    const tables = listedTables(db);
    const virtual = tables.filter((table) => table.type === "virtual");
    const rebuild = virtual.filter(rebuildableFts);
    const contentOf = new Map(
      rebuild.map((table) => ftsContentNames(db, table)).map(({ content, names }) => [content, names]),
    );
    for (const table of tables) {
      const scrubbed = table.type === "table" || (table.type === "shadow" && contentOf.has(table.name));
      if (!scrubbed) {
        continue;
      }
      try {
        await scrubTable(db, table, tally, contentOf.get(table.name));
      } catch (error) {
        if (!(error instanceof BinaryCellError)) {
          throw error;
        }
        db.exec(`DELETE FROM ${quoteIdentifier(table.name)}`);
        leftOut.push({
          what: "table",
          table: table.name,
          reason: `${error.column} holds binary data: carried only with secrets`,
        });
      }
    }
    for (const table of virtual) {
      if (rebuild.includes(table) && rebuildIndex(db, table.name)) {
        continue;
      }
      // Dropped with its shadow tables. A module this process does not have
      // cannot be dropped either: that fails the backup, naming the table.
      db.exec(`DROP TABLE ${quoteIdentifier(table.name)}`);
      dropped.push(table.name);
      leftOut.push({
        what: "table",
        table: table.name,
        reason: "a search index that cannot be rebuilt here: carried only with secrets",
      });
    }
    // The triggers go back as they were, but for one that names a table the
    // scrub dropped: it would fail every write to the table it is on.
    for (const trigger of triggers) {
      const gone = dropped.find((table) => mentions(trigger.sql, table));
      if (gone) {
        leftOut.push({
          what: "trigger",
          table: trigger.name,
          reason: `it writes to ${gone}, which was left out: carried only with secrets`,
        });
        continue;
      }
      db.exec(trigger.sql);
    }
  } finally {
    db.close();
  }
  await compactSqliteFile(path);
  return { maskedValues: tally.masked, leftOut };
}

/**
 * Clears `usage_events.served_model` in a private `usage.db` snapshot copy so
 * the internal real model id behind Player One AI plans never travels in a
 * backup or Move archive (secrets-on or secrets-off). Runs before
 * `finishDatabaseCopy` / `redactDatabaseCopy` so `compactSqliteFile` rewrites
 * pages cleanly and leaves no bytes in free pages.
 */
export function stripUsageServedModelFromSnapshot(path: string): void {
  const db = new DatabaseSync(path);
  try {
    const columns = tableColumns(db, "usage_events");
    if (!columns.includes("served_model")) {
      return;
    }
    db.exec("PRAGMA secure_delete = ON");
    db.exec("UPDATE usage_events SET served_model = NULL WHERE served_model IS NOT NULL");
  } finally {
    db.close();
  }
}

/**
 * Takes the kept copies of replaced harness settings out of a private `routing.db` snapshot: they stay on the
 * installation that made them. Runs before the copy is compacted, so no bytes stay in free pages.
 */
export function stripReplacedHarnessSettingsFromSnapshot(path: string): void {
  const db = new DatabaseSync(path);
  try {
    if (tableColumns(db, "routing_settings").length === 0) {
      return;
    }
    db.exec("PRAGMA secure_delete = ON");
    db.prepare("DELETE FROM routing_settings WHERE substr(key, 1, ?) = ?").run(
      REPLACED_HARNESS_SETTINGS_PREFIX.length,
      REPLACED_HARNESS_SETTINGS_PREFIX,
    );
  } finally {
    db.close();
  }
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
 * expression, redacted unless `redact` is false, read a page at a time: by
 * rowid, or for a WITHOUT ROWID table in primary-key order. A row whose
 * identifying value (see `uniqueColumns`) is redacted or masked is left out:
 * it could not be restored as itself, and would overwrite its neighbours. A
 * BLOB that is text is redacted as text; a binary one in a column not known to
 * be harmless throws `BinaryCellError` (the table is then not carried).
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
  const withRowid = hasRowid(db, table);
  const order = withRowid ? "rowid" : primaryKeyColumns(db, table).map(quoteIdentifier).join(", ");
  const page = withRowid
    ? db.prepare(
        `SELECT rowid AS "__backup_rowid", ${selectList} FROM ${quotedTable} WHERE ${filter ? `(${filter}) AND ` : ""}rowid > ? ORDER BY rowid LIMIT ?`,
      )
    : db.prepare(
        `SELECT ${selectList} FROM ${quotedTable} ${filter ? `WHERE (${filter})` : ""} ORDER BY ${order} LIMIT ? OFFSET ?`,
      );
  const identifying = redact ? uniqueColumns(db, table) : new Set<string>();
  let after = Number.MIN_SAFE_INTEGER;
  let offset = 0;
  for (;;) {
    const rows = (withRowid ? page.all(after, PAGE_ROWS) : page.all(PAGE_ROWS, offset)) as Array<
      Record<string, unknown>
    >;
    if (rows.length === 0) {
      break;
    }
    offset += rows.length;
    for (const row of rows) {
      // A page of large rows scrubbed one by one can outlast a turn.
      await yieldTurnIfDue();
      if (withRowid) {
        after = Number(row.__backup_rowid);
      }
      const record: Record<string, unknown> = {};
      let identityRedacted = false;
      for (const column of columns) {
        const value = redact ? redactCell(table, column, row[column], tally) : row[column];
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
