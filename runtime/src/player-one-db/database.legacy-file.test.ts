import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import {
  LEGACY_DB_FILENAME,
  PLAYER_ONE_DB_FILENAME,
  adoptLegacyDbFile,
  getPlayerOneDb,
  setPlayerOneDbPathForTests,
} from "./database.js";

/**
 * The one old name the runtime still knows: a database left as `easy.db` by a
 * host the one-time conversion missed is renamed to `1p.db` before the first
 * open, and never opened under its old name.
 */

const tempDirs: string[] = [];

function makeStateDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-db-legacy-file-"));
  tempDirs.push(dir);
  return dir;
}

function writeProbeDb(file: string, marker: string): void {
  const db = new (requireNodeSqlite().DatabaseSync)(file);
  db.exec("CREATE TABLE legacy_probe (marker TEXT NOT NULL);");
  db.prepare("INSERT INTO legacy_probe (marker) VALUES (?)").run(marker);
  db.close();
}

afterEach(() => {
  setPlayerOneDbPathForTests(null);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("the legacy database file", () => {
  it("is easy.db, beside 1p.db", () => {
    expect(LEGACY_DB_FILENAME).toBe("easy.db");
    expect(PLAYER_ONE_DB_FILENAME).toBe("1p.db");
  });

  it("is renamed to 1p.db before the first open, with its data", () => {
    const stateDir = makeStateDir();
    const legacy = path.join(stateDir, LEGACY_DB_FILENAME);
    const file = path.join(stateDir, PLAYER_ONE_DB_FILENAME);
    writeProbeDb(legacy, "from-the-old-name");

    setPlayerOneDbPathForTests(file);
    const row = getPlayerOneDb().prepare("SELECT marker FROM legacy_probe").get() as { marker: string };

    expect(row.marker).toBe("from-the-old-name");
    expect(fs.existsSync(legacy)).toBe(false);
  });

  it("brings its write-ahead log and shared-memory files with it", () => {
    const stateDir = makeStateDir();
    const legacy = path.join(stateDir, LEGACY_DB_FILENAME);
    const file = path.join(stateDir, PLAYER_ONE_DB_FILENAME);
    for (const name of [legacy, `${legacy}-wal`, `${legacy}-shm`]) {
      fs.writeFileSync(name, name);
    }

    expect(adoptLegacyDbFile(file)).toBe(true);

    expect(fs.readFileSync(file, "utf8")).toBe(legacy);
    expect(fs.readFileSync(`${file}-wal`, "utf8")).toBe(`${legacy}-wal`);
    expect(fs.readFileSync(`${file}-shm`, "utf8")).toBe(`${legacy}-shm`);
    expect(fs.readdirSync(stateDir).toSorted()).toEqual(["1p.db", "1p.db-shm", "1p.db-wal"]);
  });

  it("is left alone when 1p.db already exists", () => {
    const stateDir = makeStateDir();
    const legacy = path.join(stateDir, LEGACY_DB_FILENAME);
    const file = path.join(stateDir, PLAYER_ONE_DB_FILENAME);
    fs.writeFileSync(legacy, "old");
    fs.writeFileSync(file, "new");

    expect(adoptLegacyDbFile(file)).toBe(false);

    expect(fs.readFileSync(legacy, "utf8")).toBe("old");
    expect(fs.readFileSync(file, "utf8")).toBe("new");
  });

  it("does nothing when there is no legacy file, or the database is not 1p.db", () => {
    const stateDir = makeStateDir();
    expect(adoptLegacyDbFile(path.join(stateDir, PLAYER_ONE_DB_FILENAME))).toBe(false);
    expect(fs.readdirSync(stateDir)).toEqual([]);

    fs.writeFileSync(path.join(stateDir, LEGACY_DB_FILENAME), "old");
    expect(adoptLegacyDbFile(path.join(stateDir, "store.1p.db"))).toBe(false);
    expect(fs.readdirSync(stateDir)).toEqual([LEGACY_DB_FILENAME]);
  });
});
