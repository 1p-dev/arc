import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/io.js";
import type { PlayerOneConfig } from "../config/types.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { updateDbPath } from "../update-gate/db.js";
import {
  BUILD_DATE_VERSION,
  createUpdateDbVersionNormaliseMigration,
  isBuildDateVersion,
  migration,
  UPDATE_DB_VERSION_NORMALISE_ID,
} from "./2026-08-28-update-db-version-normalise.js";
import { playerOneMigrationMarkerKey, runPlayerOneMigrations } from "./index.js";
import type { PlayerOneMigrationLogger } from "./types.js";

/**
 * The first migration the R2 runner carries: a `lastVersion` the plugin's
 * former dev stamp wrote as a build date (`8.20.1744`) becomes the platform
 * version once, so the next release compares as newer. Exercised through the
 * runner against a temp 1p.db, with the update db under a temp workspace
 * the runtime config snapshot points at, the way the gateway resolves it.
 */

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
const ownershipStore = globalThis as Record<PropertyKey, unknown>;
const silentLog: PlayerOneMigrationLogger = { info: () => {}, warn: () => {} };

let root: string;
let workspace: string;
let dbPath: string;

function writeDb(doc: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.writeFileSync(dbPath, JSON.stringify(doc, null, 2) + "\n", "utf-8");
}

function readDb(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(dbPath, "utf-8"));
}

function readMarker(): string | undefined {
  const row = getPlayerOneDb()
    .prepare("SELECT value FROM player_one_meta WHERE key = ?")
    .get(playerOneMigrationMarkerKey(UPDATE_DB_VERSION_NORMALISE_ID)) as { value?: unknown } | undefined;
  return typeof row?.value === "string" ? row.value : undefined;
}

const NOW = new Date("2026-08-29T10:00:00.000Z");

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "update-db-normalise-"));
  workspace = path.join(root, "workspaces", "main");
  dbPath = updateDbPath(workspace);
  setPlayerOneDbPathForTests(path.join(root, "1p.db"));
  closePlayerOneDb();
  claimGatewayProcessOwnership();
  const cfg = { agents: { list: [{ id: "main", workspace }] } } as PlayerOneConfig;
  setRuntimeConfigSnapshot(cfg, cfg);
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
  delete ownershipStore[ownershipKey];
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the build-date grammar", () => {
  it("matches the plugin's former M.D.HHMM stamp and nothing the platform writes", () => {
    for (const date of ["8.20.1744", "12.31.2359", "1.1.0000", "6.16.1121"]) {
      expect(isBuildDateVersion(date)).toBe(true);
    }
    for (const version of [
      "0.3.176",
      "0.3.176-dev.202608281704.0c81f8a1a",
      "0.0.0",
      "0.0.0-dev.202608281551+b61b8c5",
      "13.1.0000",
      "8.32.1744",
      "8.20.174",
      "v8.20.1744",
      "",
      undefined,
      12,
    ]) {
      expect(isBuildDateVersion(version)).toBe(false);
    }
    expect(BUILD_DATE_VERSION.test("8.20.1744")).toBe(true);
  });
});

describe("through the runner", () => {
  const subject = createUpdateDbVersionNormaliseMigration({
    currentVersion: () => "0.3.176-dev.202608281704.0c81f8a1a",
    now: () => NOW,
  });

  it("rewrites a build-date lastVersion to the platform version, keeps the rest, and is marked", () => {
    writeDb({
      lastVersion: "8.20.1744",
      updatedAt: "2026-08-20T15:51:44.031Z",
      clearedOutcome: "complete",
      clearedReason: "walkthrough-complete",
      lock: { sessionKey: "agent:main:direct:x" },
    });
    const summary = runPlayerOneMigrations({ migrations: [subject], log: silentLog });
    expect(summary.results[0]).toMatchObject({
      id: UPDATE_DB_VERSION_NORMALISE_ID,
      outcome: "ran",
      verified: true,
    });
    expect(readDb()).toEqual({
      lastVersion: "0.3.176-dev.202608281704.0c81f8a1a",
      updatedAt: NOW.toISOString(),
      clearedOutcome: "complete",
      clearedReason: `${UPDATE_DB_VERSION_NORMALISE_ID}: 8.20.1744 was a build date, not a platform version`,
      lock: { sessionKey: "agent:main:direct:x" },
    });
    expect(readMarker()).toBeDefined();
    expect(fs.readdirSync(path.dirname(dbPath)).some((name) => name.endsWith(".tmp"))).toBe(false);
  });

  it("adopts a release-tag lastVersion without touching the file", () => {
    writeDb({ lastVersion: "0.3.171", updatedAt: "2026-08-20T15:51:44.031Z" });
    const before = fs.readFileSync(dbPath, "utf-8");
    const summary = runPlayerOneMigrations({ migrations: [subject], log: silentLog });
    expect(summary.results[0]?.outcome).toBe("adopted");
    expect(fs.readFileSync(dbPath, "utf-8")).toBe(before);
    expect(readMarker()).toBeDefined();
  });

  it("adopts a dev-stamp lastVersion and an absent or unparseable db the same way", () => {
    writeDb({ lastVersion: "0.3.176-dev.202608281551.b61b8c52a", updatedAt: "x" });
    expect(runPlayerOneMigrations({ migrations: [subject], log: silentLog }).results[0]?.outcome).toBe("adopted");

    closePlayerOneDb();
    setPlayerOneDbPathForTests(path.join(root, "player-one-2.db"));
    fs.rmSync(dbPath, { force: true });
    expect(runPlayerOneMigrations({ migrations: [subject], log: silentLog }).results[0]?.outcome).toBe("adopted");
    expect(fs.existsSync(dbPath)).toBe(false);

    closePlayerOneDb();
    setPlayerOneDbPathForTests(path.join(root, "player-one-3.db"));
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.writeFileSync(dbPath, "{not json", "utf-8");
    expect(runPlayerOneMigrations({ migrations: [subject], log: silentLog }).results[0]?.outcome).toBe("adopted");
    expect(fs.readFileSync(dbPath, "utf-8")).toBe("{not json");
  });

  it("a second boot does not run it again, and a later date-shaped write is left to the next migration", () => {
    writeDb({ lastVersion: "8.20.1744", updatedAt: "x" });
    expect(runPlayerOneMigrations({ migrations: [subject], log: silentLog }).results[0]?.outcome).toBe("ran");
    const after = fs.readFileSync(dbPath, "utf-8");
    expect(runPlayerOneMigrations({ migrations: [subject], log: silentLog }).results[0]?.outcome).toBe(
      "already-marked",
    );
    expect(fs.readFileSync(dbPath, "utf-8")).toBe(after);
  });

  it("with no runtime config snapshot it cannot locate the db, converts nothing and is marked", () => {
    clearRuntimeConfigSnapshot();
    writeDb({ lastVersion: "8.20.1744", updatedAt: "x" });
    const warnings: string[] = [];
    const summary = runPlayerOneMigrations({
      migrations: [subject],
      log: { info: () => {}, warn: (m) => warnings.push(m) },
    });
    expect(summary.results[0]?.outcome).toBe("adopted");
    expect(readDb().lastVersion).toBe("8.20.1744");
    expect(warnings.some((w) => w.includes("cannot be located"))).toBe(true);
  });
});

describe("the registered migration", () => {
  it("is the one the registry carries, with the id its file name says", () => {
    expect(migration.id).toBe(UPDATE_DB_VERSION_NORMALISE_ID);
    expect(migration.kind).toBe("boot-once");
    expect(migration.introducedIn).toBe("0.3.177");
  });
});
