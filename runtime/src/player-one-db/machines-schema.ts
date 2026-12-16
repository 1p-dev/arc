import type { DatabaseSync } from "node:sqlite";
import { createSubsystemLogger } from "../logging/subsystem.js";

const log = createSubsystemLogger("db");

/**
 * Machines in 1p.db (schema version 63, paired computers at 69;
 * private-repo/1p/plans/machines/PLAN.md, "A machine's record"). Called once from `migratePlayerOneDb`, the
 * one migration owner, after `ensureLocksSchema`. A new table only, so a fresh
 * database and a migrated one take the same path and no existing row is
 * touched. `machines/store.ts` is the only module that reads or writes it.
 *
 * A row is one place work can run. `name` is a lower-case slug and the row's
 * key; its seat resource in the lock pool is `machine:<name>`. `kind` is
 * `local` (the installation's own machine, which has no row until somebody
 * records what they found there), `ssh`, which carries `host`, `port`, `user`
 * and `key_ref`, a `vault:<item-id>` reference and never a key, or `sidekick`,
 * a computer paired through Sidekick, which carries only `node_id`, the node
 * id its pairing gave it. A `local` row carries none of the five, an `ssh` row
 * the four of its address and a `sidekick` row its node id alone: the CHECKs
 * make a half-described machine impossible to store. One computer is one
 * record, so a node id is unique among the rows that have one.
 *
 * `setup_json` is what was found installed there (a list), `room_json` what
 * was last measured (an object, or NULL before anyone measured), `notes` a
 * bounded paragraph. They are written whole by the store after the boundary
 * (`machines/validate.ts`) has checked them; the length and shape limits are
 * not CHECKs on purpose, so a later image may raise one.
 *
 * Every field an ssh client is handed is also held here to the character set
 * the boundary admits, as a last line: a name is lower-case letters, digits
 * and hyphens; a host is lower-case letters, digits, dots, colons and hyphens
 * (not beginning with a dash or dot, no empty label); a user is letters,
 * digits, underscore, dot and hyphen beginning with a letter, digit or
 * underscore, and not all digits;
 * a key reference is `vault:` and an id of letters, digits, underscore and
 * hyphen. A raw INSERT, a restore or a future writer that skips the boundary
 * meets the same refusal, and the store reads each row back through the
 * boundary's readers besides (`machines/row.ts`), since a CHECK can be
 * bypassed and this one cannot say a host name is valid, only plain.
 * The one row named `local` is the local machine, and no other kind may take
 * that name. A name that begins `damaged-` and a digit is reserved: it is how a
 * record the store cannot read is called (`damaged-<rowid>`), so a machine is
 * never mistaken for one.
 *
 * Paired computers came with schema version 69 (`MACHINES_PAIRED_COMPUTERS_
 * SCHEMA_VERSION`). SQLite cannot change a CHECK in place, so a table made
 * before then, which has no `node_id`, is rebuilt once: the new table is made
 * beside it, every row is copied with its row number (a damaged record's
 * handle is its row number), and the old one is dropped, in one transaction.
 * A row that broke the old CHECKs, which only a bypassed CHECK can leave, is
 * not copied: the new CHECKs refuse it for the same reason, and it was read as
 * damaged and used for nothing. The boot takes its pre-migration copy of 1p.db
 * before any of this runs.
 *
 * The same rebuild runs once more for a table whose user CHECK is the one
 * before logins could begin with a digit (`MACHINES_USER_RULE_SCHEMA_VERSION`):
 * it is told by its stored SQL lacking `MACHINES_USER_CHECK`. The new rule
 * admits every user the old one did, so no row is left behind; a table made
 * before paired computers takes both changes in one rebuild.
 */

/**
 * The user CHECK, one constant so the DDL and the test for an older table read the same text. It holds exactly what
 * `readUser` in `machines/validate.ts` admits: letters, digits, `_`, `.` and `-`, 1 to 64, beginning with a letter,
 * digit or `_`, and not all digits.
 */
export const MACHINES_USER_CHECK = `user IS NULL OR (
          length(user) BETWEEN 1 AND 64
          AND user GLOB '[A-Za-z0-9_]*'
          AND user NOT GLOB '*[^A-Za-z0-9_.-]*'
          AND user GLOB '*[^0-9]*'
        )`;
const MACHINES_COLUMNS = `
      name        TEXT PRIMARY KEY CHECK (
        length(name) BETWEEN 1 AND 32
        AND name = lower(name)
        AND name NOT GLOB '*[^a-z0-9-]*'
        AND name NOT GLOB '-*'
        AND name NOT GLOB 'damaged-[0-9]*'
      ),
      kind        TEXT NOT NULL CHECK (kind IN ('local', 'ssh', 'sidekick')),
      host        TEXT CHECK (
        host IS NULL OR (
          length(host) BETWEEN 1 AND 253
          AND host NOT GLOB '*[^a-z0-9.:-]*'
          AND host NOT GLOB '[-.]*'
          AND host NOT GLOB '*.'
          AND host NOT GLOB '*..*'
        )
      ),
      port        INTEGER CHECK (port IS NULL OR (port BETWEEN 1 AND 65535)),
      user        TEXT CHECK (
        ${MACHINES_USER_CHECK}
      ),
      key_ref     TEXT CHECK (
        key_ref IS NULL OR (
          length(key_ref) <= 134
          AND key_ref GLOB 'vault:[A-Za-z0-9]*'
          AND key_ref NOT GLOB 'vault:*[^A-Za-z0-9_-]*'
        )
      ),
      setup_json  TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(setup_json)),
      room_json   TEXT CHECK (room_json IS NULL OR json_valid(room_json)),
      notes       TEXT NOT NULL DEFAULT '',
      created_by  TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      updated_by  TEXT NOT NULL,
      updated_at  INTEGER NOT NULL,
      node_id     TEXT CHECK (
        node_id IS NULL OR (
          length(node_id) BETWEEN 1 AND 128
          AND node_id GLOB '[A-Za-z0-9]*'
          AND node_id NOT GLOB '*[^A-Za-z0-9._:-]*'
        )
      ),
      seat_limit  INTEGER CHECK (seat_limit IS NULL OR (seat_limit BETWEEN 1 AND 1000)),
      CHECK (
        (kind = 'local' AND host IS NULL AND port IS NULL AND user IS NULL AND key_ref IS NULL AND node_id IS NULL)
        OR (kind = 'ssh' AND host IS NOT NULL AND port IS NOT NULL AND user IS NOT NULL AND key_ref IS NOT NULL
          AND node_id IS NULL)
        OR (kind = 'sidekick' AND host IS NULL AND port IS NULL AND user IS NULL AND key_ref IS NULL
          AND node_id IS NOT NULL)
      ),
      -- The installation's own machine is the one row named local, and no other machine may take that name.
      CHECK (kind <> 'local' OR name = 'local'),
      CHECK (name <> 'local' OR kind = 'local')
`;

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(
    (row) => row.name === column,
  );
}

function columnNames(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name);
}

function tableSql(db: DatabaseSync, table: string): string {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as
    | { sql?: unknown }
    | undefined;
  return typeof row?.sql === "string" ? row.sql : "";
}

function tableExists(db: DatabaseSync, table: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
}

/**
 * Rebuilds the table to today's columns and CHECKs in one transaction: every column the old table has is copied, with
 * each row's number (a damaged record's handle). On any failure it rolls back and the old table stands as it was.
 */
function rebuildMachinesTable(db: DatabaseSync, reason: "paired-computers" | "user-rule"): void {
  const columns = columnNames(db, "machines").join(", ");
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("DROP TABLE IF EXISTS machines_next");
    db.exec(`CREATE TABLE machines_next (${MACHINES_COLUMNS})`);
    // OR IGNORE skips only a row the old CHECKs should have refused (see the header); every other row is copied whole.
    db.exec(`INSERT OR IGNORE INTO machines_next (rowid, ${columns}) SELECT rowid, ${columns} FROM machines`);
    const count = (table: string) =>
      Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
    const before = count("machines");
    const copied = count("machines_next");
    db.exec("DROP TABLE machines");
    db.exec("ALTER TABLE machines_next RENAME TO machines");
    db.exec("COMMIT");
    log.info(
      `evt=machines-table-rebuilt rows=${copied}${before > copied ? ` skipped=${before - copied}` : ""} reason=${reason}`,
    );
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function ensureMachinesSchema(db: DatabaseSync): void {
  if (tableExists(db, "machines")) {
    if (!hasColumn(db, "machines", "node_id")) {
      rebuildMachinesTable(db, "paired-computers");
    } else if (!tableSql(db, "machines").includes(MACHINES_USER_CHECK)) {
      rebuildMachinesTable(db, "user-rule");
    }
  }
  db.exec(`CREATE TABLE IF NOT EXISTS machines (${MACHINES_COLUMNS})`);
  if (!hasColumn(db, "machines", "seat_limit")) {
    db.exec(
      "ALTER TABLE machines ADD COLUMN seat_limit INTEGER CHECK (seat_limit IS NULL OR (seat_limit BETWEEN 1 AND 1000))",
    );
  }
  // One computer, one record: two names for one paired computer would be two lists of seats for one machine.
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_machines_node ON machines(node_id) WHERE node_id IS NOT NULL");
}
