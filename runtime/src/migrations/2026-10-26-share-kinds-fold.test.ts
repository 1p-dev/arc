/**
 * The fold's one-time drop (private-repo/1p/plans/shared-documents/ D13, lanes/fold.md F8):
 * a schema 57 database holding public links and chat invites in the three
 * retired tables, as an instance that ran the previous release has them.
 *
 * Pinned: the tables go, the `@open` grants their rows name are revoked with
 * their live conversations, a paired grant and a grant an agent share holds
 * are untouched, `verify` answers from the data, a second run changes nothing,
 * and a fresh database is already in the target shape. After a rollback, whose
 * older image recreated the tables, the runner finds the marker standing and
 * `undone` answering yes, and drops them again under the same rule (security
 * review finding 16).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { FOLDED_A2A_TABLES } from "../a2a/open/fold-drop.js";
import {
  contextRow,
  grantState,
  migratedFoldDb,
  recreateFoldedTables,
  seedAgentShare,
  seedContext,
  seedGrant,
  seedOldInvite,
  seedOldOpenRow,
  tableNames,
} from "../a2a/open/fold-drop.test-helpers.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { migration } from "./2026-10-26-share-kinds-fold.js";
import { runPlayerOneMigrations } from "./index.js";
import { PLAYER_ONE_MIGRATIONS } from "./registry.js";
import type { PlayerOneMigrationContext } from "./types.js";

const quiet = { info: () => {}, warn: () => {} };
const open: Array<{ close: () => void }> = [];

function schema57() {
  const db = migratedFoldDb();
  open.push(db);
  recreateFoldedTables(db);
  return db;
}

function context(db: ReturnType<typeof migratedFoldDb>): PlayerOneMigrationContext {
  return { db, log: quiet };
}

afterEach(() => {
  for (const db of open.splice(0)) {
    db.close();
  }
});

describe("2026-10-26-share-kinds-fold", () => {
  it("is registered, under its file's name, as a schema migration", () => {
    expect(PLAYER_ONE_MIGRATIONS).toContain(migration);
    expect(migration.id).toBe("2026-10-26-share-kinds-fold");
    expect(migration.kind).toBe("schema");
  });

  it("drops a 57 database's public links and invites and revokes the grants their rows name with their active contexts", () => {
    const db = schema57();
    seedGrant(db, "g-open");
    seedContext(db, "g-open:visitor", "g-open");
    seedOldOpenRow(db, "pub-shop", "g-open");
    seedOldOpenRow(db, "pub-pending", null);
    seedOldInvite(db, "inv-1");

    db.exec("BEGIN IMMEDIATE");
    migration.run(context(db));
    db.exec("COMMIT");

    for (const table of FOLDED_A2A_TABLES) {
      expect(tableNames(db)).not.toContain(table);
    }
    expect(grantState(db, "g-open")).toBe("revoked");
    // The conversation ends with its grant, and carries no late-send mark.
    expect(contextRow(db, "g-open:visitor")).toEqual({ state: "revoked", late_mark_at: null });
  });

  it("leaves a paired grant and its contexts untouched", () => {
    const db = schema57();
    seedGrant(db, "g-paired", { grantee: "peer-1" });
    seedContext(db, "g-paired:ctx", "g-paired");
    seedGrant(db, "g-open");
    seedOldOpenRow(db, "pub-shop", "g-open");
    const before = db.prepare("SELECT * FROM a2a_grants WHERE grant_id = 'g-paired'").get();
    const contextBefore = db.prepare("SELECT * FROM a2a_contexts WHERE context_key = 'g-paired:ctx'").get();

    db.exec("BEGIN IMMEDIATE");
    migration.run(context(db));
    db.exec("COMMIT");

    expect(db.prepare("SELECT * FROM a2a_grants WHERE grant_id = 'g-paired'").get()).toEqual(before);
    expect(db.prepare("SELECT * FROM a2a_contexts WHERE context_key = 'g-paired:ctx'").get()).toEqual(contextBefore);
  });

  it("never revokes a grant a share_agent_links row holds, nor an @open grant no dropped row names", () => {
    const db = schema57();
    seedGrant(db, "g-share", { publicationId: "pub-new" });
    seedAgentShare(db, "share-1", "pub-new", "g-share");
    // An old row naming the same grant (a rollback image reusing it) still cannot take it.
    seedOldOpenRow(db, "pub-new", "g-share");
    seedGrant(db, "g-orphan", { publicationId: "pub-orphan" });

    db.exec("BEGIN IMMEDIATE");
    migration.run(context(db));
    db.exec("COMMIT");

    expect(grantState(db, "g-share")).toBe("active");
    expect(grantState(db, "g-orphan")).toBe("active");
  });

  it("answers verify from the data: false before the drop, true after, and a second run changes nothing", () => {
    const db = schema57();
    seedGrant(db, "g-open");
    seedOldOpenRow(db, "pub-shop", "g-open");
    expect(migration.verify(context(db))).toBe(false);

    db.exec("BEGIN IMMEDIATE");
    migration.run(context(db));
    db.exec("COMMIT");
    expect(migration.verify(context(db))).toBe(true);

    const grants = db.prepare("SELECT * FROM a2a_grants ORDER BY grant_id").all();
    const schema = db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all();
    db.exec("BEGIN IMMEDIATE");
    migration.run(context(db));
    db.exec("COMMIT");
    expect(db.prepare("SELECT * FROM a2a_grants ORDER BY grant_id").all()).toEqual(grants);
    expect(db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all()).toEqual(schema);
  });

  it("finds a fresh database already in the target shape, so the runner marks it without running", () => {
    const db = migratedFoldDb();
    open.push(db);
    expect(tableNames(db)).not.toContain("a2a_open_publications");
    expect(migration.verify(context(db))).toBe(true);
  });
});

describe("2026-10-26-share-kinds-fold after a rollback", () => {
  // The runner drives these: the fold's marker stands, an older image booted
  // and recreated the tables, and the roll-forward is the runner finding
  // `undone` true.
  const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
  let dir: string | null = null;

  /** The gateway's own database, folded, after an older image put the tables back. */
  function rolledBack(): DatabaseSync {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "share-kinds-fold-rollback-"));
    setPlayerOneDbPathForTests(path.join(dir, "1p.db"));
    claimGatewayProcessOwnership();
    const db = getPlayerOneDb();
    expect(runPlayerOneMigrations({ migrations: [migration], log: quiet }).results[0]?.outcome).toBe("adopted");
    recreateFoldedTables(db);
    return db;
  }

  afterEach(() => {
    delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
      dir = null;
    }
  });

  it("drops the reappeared tables again without revoking an agent share's grant, and leaves a grant no dropped row names", () => {
    const db = rolledBack();
    seedGrant(db, "g-share", { publicationId: "pub-shop" });
    seedAgentShare(db, "share-1", "pub-shop", "g-share");
    seedContext(db, "g-share:visitor", "g-share");
    seedGrant(db, "g-orphan", { publicationId: "pub-other" });

    const summary = runPlayerOneMigrations({ migrations: [migration], log: quiet });

    expect(summary.results[0]).toMatchObject({ outcome: "reapplied", verified: true });
    for (const table of FOLDED_A2A_TABLES) {
      expect(tableNames(db)).not.toContain(table);
    }
    expect(grantState(db, "g-share")).toBe("active");
    expect(contextRow(db, "g-share:visitor").state).toBe("active");
    expect(grantState(db, "g-orphan")).toBe("active");
    expect(runPlayerOneMigrations({ migrations: [migration], log: quiet }).results[0]?.outcome).toBe("already-marked");
  });

  it("revokes, on the roll-forward, a link the old image opened during the rollback", () => {
    const db = rolledBack();
    seedGrant(db, "g-share", { publicationId: "pub-shop" });
    seedAgentShare(db, "share-1", "pub-shop", "g-share");
    // The older image opened a link: its own row, its own @open grant, a visitor.
    seedGrant(db, "g-rollback", { publicationId: "pub-helpdesk" });
    seedOldOpenRow(db, "pub-helpdesk", "g-rollback");
    seedContext(db, "g-rollback:visitor", "g-rollback");

    runPlayerOneMigrations({ migrations: [migration], log: quiet });

    expect(grantState(db, "g-rollback")).toBe("revoked");
    expect(contextRow(db, "g-rollback:visitor")).toEqual({ state: "revoked", late_mark_at: null });
    expect(grantState(db, "g-share")).toBe("active");
  });
});
