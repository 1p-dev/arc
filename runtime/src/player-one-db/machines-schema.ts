import type { DatabaseSync } from "node:sqlite";

/**
 * Machines in 1p.db (schema version 63; private-repo/1p/plans/machines/
 * PLAN.md, "A machine's record"). Called once from `migratePlayerOneDb`, the
 * one migration owner, after `ensureLocksSchema`. A new table only, so a fresh
 * database and a migrated one take the same path and no existing row is
 * touched. `machines/store.ts` is the only module that reads or writes it.
 *
 * A row is one place work can run. `name` is a lower-case slug and the row's
 * key; its seat resource in the lock pool is `machine:<name>`. `kind` is
 * `local` (the installation's own machine, which has no row until somebody
 * records what they found there) or `ssh`, which carries `host`, `port`, `user`
 * and `key_ref`, a `vault:<item-id>` reference and never a key. A `local` row
 * carries none of the four, and an `ssh` row carries all four: the CHECKs make
 * a half-described server impossible to store.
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
 * digits, underscore, dot and hyphen beginning with a letter or underscore;
 * a key reference is `vault:` and an id of letters, digits, underscore and
 * hyphen. A raw INSERT, a restore or a future writer that skips the boundary
 * meets the same refusal, and the store reads each row back through the
 * boundary's readers besides (`machines/row.ts`), since a CHECK can be
 * bypassed and this one cannot say a host name is valid, only plain.
 * The one row named `local` is the local machine, and no other kind may take
 * that name. A name that begins `damaged-` and a digit is reserved: it is how a
 * record the store cannot read is called (`damaged-<rowid>`), so a machine is
 * never mistaken for one.
 */
export function ensureMachinesSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS machines (
      name        TEXT PRIMARY KEY CHECK (
        length(name) BETWEEN 1 AND 32
        AND name = lower(name)
        AND name NOT GLOB '*[^a-z0-9-]*'
        AND name NOT GLOB '-*'
        AND name NOT GLOB 'damaged-[0-9]*'
      ),
      kind        TEXT NOT NULL CHECK (kind IN ('local', 'ssh')),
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
        user IS NULL OR (
          length(user) BETWEEN 1 AND 64
          AND user GLOB '[A-Za-z_]*'
          AND user NOT GLOB '*[^A-Za-z0-9_.-]*'
        )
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
      CHECK (
        (kind = 'local' AND host IS NULL AND port IS NULL AND user IS NULL AND key_ref IS NULL)
        OR (kind = 'ssh' AND host IS NOT NULL AND port IS NOT NULL AND user IS NOT NULL AND key_ref IS NOT NULL)
      ),
      -- The installation's own machine is the one row named local, and no server may take that name.
      CHECK (kind <> 'local' OR name = 'local'),
      CHECK (name <> 'local' OR kind = 'local')
    )
  `);
}
