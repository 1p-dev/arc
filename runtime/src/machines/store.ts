/**
 * The `machines` table of 1p.db: every read and write of it
 * (`store.one-owner.test.ts` holds the tree to that).
 *
 * The schema is in `player-one-db/machines-schema.ts`. Input is checked where
 * it comes in (`validate.ts`), and a change runs its decision inside the write
 * lock through `changeMachine`, so two agents adding the same name, or
 * updating the same record, cannot each pass a check the other breaks. Every
 * write goes through the 1p.db write slot (`runPlayerOneDbWrite`), one
 * transaction each.
 *
 * A row is not trusted on the way out: `row.ts` reads it back through the
 * boundary's readers, and one that fails comes out as a `DamagedMachine`. Such
 * a record whose name cannot be shown is named by a handle, `damaged-<rowid>`,
 * which `readMachine` and a removal resolve by row number.
 *
 * The installation's own machine is a constant (`defaultLocalMachine`), not a
 * seeded row: it is in every answer, whether or not a row exists, and a row is
 * stored only when somebody first records what they found on it. A restore, a
 * raw delete or a database nobody has written to leaves it in the list, and a
 * row for it that does not read as the local machine is ignored.
 */

import { getPlayerOneDb, runPlayerOneDbWrite } from "../player-one-db/database.js";
import { COLUMNS, fromRow, type Row, values } from "./row.js";
import { damagedHandleRowid, defaultLocalMachine, LOCAL_MACHINE_NAME, type MachineRecord } from "./types.js";

export const MACHINES_TABLE = "machines";

/** Every column, and the row number a record without a showable name is called by. */
const SELECT = `SELECT rowid AS rowid, * FROM ${MACHINES_TABLE}`;

/** A row as a record; the local machine's row, if it does not read as the local machine, is the constant instead. */
function recordOf(row: Row): MachineRecord {
  const record = fromRow(row);
  return row.name === LOCAL_MACHINE_NAME && record.kind !== "local" ? defaultLocalMachine() : record;
}

function readRow(name: string): MachineRecord | undefined {
  const db = getPlayerOneDb();
  const rowid = damagedHandleRowid(name);
  if (rowid !== undefined) {
    // A handle names a row by number, and only a record that is damaged and shown under exactly that handle.
    const row = db.prepare(`${SELECT} WHERE rowid = ?`).get(rowid) as Row | undefined;
    const record = row ? fromRow(row) : undefined;
    return record?.kind === "damaged" && record.name === name ? record : undefined;
  }
  const row = db.prepare(`${SELECT} WHERE name = ?`).get(name) as Row | undefined;
  return row ? recordOf(row) : undefined;
}

/** One machine, the installation's own included whether or not it has a row. */
export function readMachine(name: string): MachineRecord | undefined {
  return readRow(name) ?? (name === LOCAL_MACHINE_NAME ? defaultLocalMachine() : undefined);
}

/** Every machine: this one first, then the rest by name. */
export function listMachines(): MachineRecord[] {
  const rows = (getPlayerOneDb().prepare(`${SELECT} ORDER BY name`).all() as Row[]).map(recordOf);
  const local = rows.find((row) => row.name === LOCAL_MACHINE_NAME) ?? defaultLocalMachine();
  return [local, ...rows.filter((row) => row.name !== LOCAL_MACHINE_NAME)];
}

/** What a change decides: a record to store, or the record's removal, and what to answer. */
export type MachineChange<R> = { write?: MachineRecord; remove?: true; result: R };

/**
 * What `decide` is told besides the record: how many servers and paired computers are stored now (the local machine
 * is not one), and which record, if any, already holds a paired computer's node id.
 */
export type MachineChangeContext = { servers: number; nodeOwner: (nodeId: string) => string | undefined };

function serverCount(): number {
  const row = getPlayerOneDb()
    .prepare(`SELECT COUNT(*) AS count FROM ${MACHINES_TABLE} WHERE name <> ?`)
    .get(LOCAL_MACHINE_NAME) as { count: number };
  return Number(row.count);
}

function nodeOwner(nodeId: string): string | undefined {
  const row = getPlayerOneDb().prepare(`SELECT name FROM ${MACHINES_TABLE} WHERE node_id = ?`).get(nodeId) as
    | { name: string }
    | undefined;
  return row?.name;
}

/**
 * Change one machine. `decide` sees the record as stored now (the local
 * machine's default when it has no row) or undefined, and the count of
 * servers, inside the write lock, and answers what to write and what to
 * return; it must be pure, since a busy lock runs it again.
 */
export async function changeMachine<R>(
  name: string,
  decide: (current: MachineRecord | undefined, context: MachineChangeContext) => MachineChange<R>,
): Promise<R> {
  const db = getPlayerOneDb();
  return runPlayerOneDbWrite(() => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const current = readMachine(name);
      const change = decide(current, { servers: serverCount(), nodeOwner });
      if (change.write) {
        db.prepare(
          `INSERT INTO ${MACHINES_TABLE} (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map(() => "?").join(", ")}) ON CONFLICT(name) DO UPDATE SET ${COLUMNS.slice(
            1,
          )
            .map((column) => `${column} = excluded.${column}`)
            .join(", ")}`,
        ).run(...values(change.write));
      } else if (change.remove) {
        // A damaged record goes by its row number: its stored name may be anything, or not a name at all.
        if (current?.kind === "damaged") {
          db.prepare(`DELETE FROM ${MACHINES_TABLE} WHERE rowid = ?`).run(current.rowid);
        } else {
          db.prepare(`DELETE FROM ${MACHINES_TABLE} WHERE name = ?`).run(name);
        }
      }
      db.exec("COMMIT");
      return change.result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}
