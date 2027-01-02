import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  clearPlayerOneMigrationMarkersIntroducedAfter,
  PLAYER_ONE_MIGRATION_MARKER_PREFIX,
  PLAYER_ONE_MIGRATIONS,
  playerOneMigrationDeferredKey,
  playerOneMigrationMarkerKey,
  playerOneMigrationRetireAfter,
  preparePlayerOneMigrations,
  isValidPlayerOneMigrationId,
  runPlayerOneMigrations,
} from "./index.js";
import type { PlayerOneMigration, PlayerOneMigrationLogger } from "./types.js";

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
const ownershipStore = globalThis as Record<PropertyKey, unknown>;

const silentLog: PlayerOneMigrationLogger = { info: () => {}, warn: () => {} };

/** A migration that records the order it ran in and can be told to fail. */
function testMigration(
  id: string,
  overrides: Partial<PlayerOneMigration> & { onRun?: () => void } = {},
): PlayerOneMigration {
  const { onRun, ...rest } = overrides;
  return {
    id,
    introducedIn: "0.3.174",
    kind: "boot-once",
    run: () => onRun?.(),
    verify: () => false,
    ...rest,
  };
}

function readMarker(id: string): string | undefined {
  const row = getPlayerOneDb()
    .prepare("SELECT value FROM player_one_meta WHERE key = ?")
    .get(playerOneMigrationMarkerKey(id)) as { value?: unknown } | undefined;
  return typeof row?.value === "string" ? row.value : undefined;
}

function readDeferredState(id: string): string | undefined {
  const row = getPlayerOneDb()
    .prepare("SELECT value FROM player_one_meta WHERE key = ?")
    .get(playerOneMigrationDeferredKey(id)) as { value?: unknown } | undefined;
  return typeof row?.value === "string" ? row.value : undefined;
}

function probeRows(): string[] {
  return (getPlayerOneDb().prepare("SELECT id FROM r2_probe ORDER BY id").all() as { id: string }[]).map(
    (row) => row.id,
  );
}

/**
 * A database path whose parent is a FILE, so any attempt to open it throws.
 * Used to prove a code path never reached the database, rather than merely
 * asserting it wrote nothing there.
 */
function unopenableDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-migrations-"));
  const file = path.join(dir, "not-a-directory");
  fs.writeFileSync(file, "");
  return path.join(file, "1p.db");
}

beforeEach(() => {
  closePlayerOneDb();
  getPlayerOneDb().exec("CREATE TABLE IF NOT EXISTS r2_probe (id TEXT PRIMARY KEY)");
});

afterEach(() => {
  delete ownershipStore[ownershipKey];
  setPlayerOneDbPathForTests(null);
  closePlayerOneDb();
});

describe("runPlayerOneMigrations: gateway process only", () => {
  it("refuses outside the gateway process, without opening the database", () => {
    // Falsifiable: the path cannot be opened, so a run that reached the
    // database would come back with a failed result instead of a clean refusal.
    setPlayerOneDbPathForTests(unopenableDbPath());
    let ran = false;
    const summary = runPlayerOneMigrations({
      migrations: [testMigration("2026-09-01-refuses", { onRun: () => (ran = true) })],
      log: silentLog,
    });

    expect(summary.skippedReason).toBe("not-gateway-process");
    expect(summary.results).toEqual([]);
    expect(ran).toBe(false);
  });

  it("reaches the database once the process owns a gateway lifecycle", () => {
    // The other side of the same condition: identical input, ownership claimed,
    // and the runner now gets as far as the (deliberately broken) open. Without
    // this pair, a runner that never ran anything would pass the test above.
    setPlayerOneDbPathForTests(unopenableDbPath());
    claimGatewayProcessOwnership();
    const summary = runPlayerOneMigrations({
      migrations: [testMigration("2026-09-01-refuses")],
      log: silentLog,
    });

    expect(summary.skippedReason).toBeNull();
    expect(summary.results).toHaveLength(1);
    expect(summary.results[0]?.outcome).toBe("failed");
    expect(summary.results[0]?.error).toBeTruthy();
  });
});

describe("runPlayerOneMigrations: empty registry", () => {
  it("is a no-op with zero migrations, without opening the database", () => {
    setPlayerOneDbPathForTests(unopenableDbPath());
    claimGatewayProcessOwnership();

    expect(runPlayerOneMigrations({ migrations: [], log: silentLog })).toEqual({
      skippedReason: "no-migrations",
      results: [],
    });
  });

  it("ships with an empty registry whose entries would all be well formed", () => {
    for (const migration of PLAYER_ONE_MIGRATIONS) {
      expect(isValidPlayerOneMigrationId(migration.id)).toBe(true);
      expect(playerOneMigrationRetireAfter(migration.introducedIn)).not.toBeNull();
    }
    expect(new Set(PLAYER_ONE_MIGRATIONS.map((migration) => migration.id)).size).toBe(PLAYER_ONE_MIGRATIONS.length);
  });
});

describe("runPlayerOneMigrations: ordering", () => {
  it("runs in id order, not registry order", () => {
    claimGatewayProcessOwnership();
    const order: string[] = [];
    const record = (id: string) => testMigration(id, { onRun: () => order.push(id) });

    runPlayerOneMigrations({
      migrations: [record("2026-09-03-third"), record("2026-09-01-first"), record("2026-09-02-second")],
      log: silentLog,
    });

    expect(order).toEqual(["2026-09-01-first", "2026-09-02-second", "2026-09-03-third"]);
  });

  it("reports results in the same id order it ran them in", () => {
    claimGatewayProcessOwnership();
    const summary = runPlayerOneMigrations({
      migrations: [testMigration("2026-09-03-third"), testMigration("2026-09-01-first")],
      log: silentLog,
    });

    expect(summary.results.map((result) => result.id)).toEqual(["2026-09-01-first", "2026-09-03-third"]);
  });

  it("does not let one migration's failure stop the next", () => {
    claimGatewayProcessOwnership();
    const summary = runPlayerOneMigrations({
      migrations: [
        testMigration("2026-09-01-throws", {
          run: () => {
            throw new Error("conversion failed");
          },
        }),
        testMigration("2026-09-02-survives", {
          run: ({ db }) => db.prepare("INSERT INTO r2_probe (id) VALUES (?)").run("survives"),
        }),
      ],
      log: silentLog,
    });

    expect(summary.results.map((result) => result.outcome)).toEqual(["failed", "ran"]);
    expect(probeRows()).toEqual(["survives"]);
  });
});

describe("runPlayerOneMigrations: the marker and the run are one transaction", () => {
  it("commits the work and the marker together", () => {
    claimGatewayProcessOwnership();
    const summary = runPlayerOneMigrations({
      migrations: [
        testMigration("2026-09-01-commits", {
          run: ({ db }) => db.prepare("INSERT INTO r2_probe (id) VALUES (?)").run("committed"),
        }),
      ],
      log: silentLog,
    });

    expect(summary.results[0]?.outcome).toBe("ran");
    expect(probeRows()).toEqual(["committed"]);
    expect(readMarker("2026-09-01-commits")).toContain('"outcome":"ran"');
  });

  it("rolls the work back with the marker when a later step throws", () => {
    claimGatewayProcessOwnership();
    const summary = runPlayerOneMigrations({
      migrations: [
        testMigration("2026-09-01-half", {
          run: ({ db }) => {
            db.prepare("INSERT INTO r2_probe (id) VALUES (?)").run("half-written");
            throw new Error("failed after writing");
          },
        }),
      ],
      log: silentLog,
    });

    expect(summary.results[0]?.outcome).toBe("failed");
    expect(summary.results[0]?.error).toContain("failed after writing");
    // Neither half survives: no committed work without a marker, and no marker
    // without the work. This is what makes the next boot's retry safe.
    expect(probeRows()).toEqual([]);
    expect(readMarker("2026-09-01-half")).toBeUndefined();
  });

  it("marks the writer key under the one prefix, in player_one_meta", () => {
    claimGatewayProcessOwnership();
    runPlayerOneMigrations({ migrations: [testMigration("2026-09-01-key")], log: silentLog });

    const keys = (getPlayerOneDb().prepare("SELECT key FROM player_one_meta").all() as { key: string }[]).map(
      (row) => row.key,
    );
    expect(keys).toContain(`${PLAYER_ONE_MIGRATION_MARKER_PREFIX}2026-09-01-key`);
  });
});

describe("runPlayerOneMigrations: idempotence", () => {
  it("does not run a marked migration again", () => {
    claimGatewayProcessOwnership();
    let runs = 0;
    const migrations = [testMigration("2026-09-01-once", { onRun: () => (runs += 1) })];

    expect(runPlayerOneMigrations({ migrations, log: silentLog }).results[0]?.outcome).toBe("ran");
    const second = runPlayerOneMigrations({ migrations, log: silentLog });

    expect(second.results[0]?.outcome).toBe("already-marked");
    expect(runs).toBe(1);
  });

  it("marks without running when verify already reports the target shape", () => {
    claimGatewayProcessOwnership();
    let runs = 0;
    const summary = runPlayerOneMigrations({
      migrations: [testMigration("2026-09-01-fresh", { verify: () => true, onRun: () => (runs += 1) })],
      log: silentLog,
    });

    expect(summary.results[0]).toMatchObject({ outcome: "adopted", verified: true });
    expect(runs).toBe(0);
    expect(readMarker("2026-09-01-fresh")).toContain('"outcome":"adopted"');
  });

  it("keeps the marker but reports a run that verify still calls incomplete", () => {
    claimGatewayProcessOwnership();
    const summary = runPlayerOneMigrations({
      migrations: [testMigration("2026-09-01-partial", { verify: () => false })],
      log: silentLog,
    });

    expect(summary.results[0]).toMatchObject({ outcome: "ran", verified: false });
    expect(readMarker("2026-09-01-partial")).toBeDefined();
  });
});

describe("runPlayerOneMigrations: a deferral", () => {
  it("runs nothing and marks nothing while it says not yet, logs it as information, and runs once it says go", () => {
    claimGatewayProcessOwnership();
    let waiting: string | undefined = "the other step has not had long enough";
    let runs = 0;
    const lines: string[] = [];
    const log: PlayerOneMigrationLogger = {
      info: (line) => lines.push(`info:${line}`),
      warn: (line) => lines.push(`warn:${line}`),
    };
    const migration = testMigration("2026-09-24-waits", { deferral: () => waiting, onRun: () => (runs += 1) });

    const first = runPlayerOneMigrations({ migrations: [migration], log });
    expect(first.results[0]).toMatchObject({ outcome: "deferred", deferredBecause: waiting });
    expect(runs).toBe(0);
    expect(readMarker("2026-09-24-waits")).toBeUndefined();
    expect(lines).toEqual([`info:2026-09-24-waits: deferred to a later boot: ${waiting}`]);

    waiting = undefined;
    const second = runPlayerOneMigrations({ migrations: [migration], log });
    expect(second.results[0]?.outcome).toBe("ran");
    expect(runs).toBe(1);
    expect(readMarker("2026-09-24-waits")).toBeDefined();
  });

  it("is never asked for a tenant already in the target shape, which is marked at once", () => {
    claimGatewayProcessOwnership();
    const migration = testMigration("2026-09-24-waits", { verify: () => true, deferral: () => "not yet" });
    expect(runPlayerOneMigrations({ migrations: [migration], log: silentLog }).results[0]?.outcome).toBe("adopted");
  });

  it("treats a deferral check that throws as a failure, and never runs", () => {
    claimGatewayProcessOwnership();
    let runs = 0;
    const migration = testMigration("2026-09-24-waits", {
      deferral: () => {
        throw new Error("cannot tell");
      },
      onRun: () => (runs += 1),
    });
    const result = runPlayerOneMigrations({ migrations: [migration], log: silentLog }).results[0];
    expect(result).toMatchObject({ outcome: "failed", error: "cannot tell" });
    expect(runs).toBe(0);
    expect(readMarker("2026-09-24-waits")).toBeUndefined();
  });

  it("persists deferredState write-once, passes it to subsequent prepare calls, and removes it on completion or clear", async () => {
    claimGatewayProcessOwnership();
    const seenDeferredStates: Array<string | undefined> = [];
    let waiting: string | undefined = "waiting for prerequisite";
    let snapshotToReturn = '{"captured":"boot-1"}';
    const migration = testMigration("2026-09-24-stateful", {
      introducedIn: "4.2.5",
      prepare: async ({ deferredState }) => {
        seenDeferredStates.push(deferredState);
        return { snapshot: snapshotToReturn };
      },
      deferral: () => waiting,
      deferredState: (context) => (context.prepared as { snapshot?: string } | undefined)?.snapshot,
    });

    const firstPrepared = await preparePlayerOneMigrations({ migrations: [migration], log: silentLog });
    const first = runPlayerOneMigrations({ migrations: [migration], log: silentLog, prepared: firstPrepared });
    expect(first.results[0]?.outcome).toBe("deferred");
    expect(readDeferredState("2026-09-24-stateful")).toBe('{"captured":"boot-1"}');

    // Second deferral receives Boot 1's snapshot and does not overwrite it.
    snapshotToReturn = '{"captured":"boot-2"}';
    const secondPrepared = await preparePlayerOneMigrations({ migrations: [migration], log: silentLog });
    const second = runPlayerOneMigrations({ migrations: [migration], log: silentLog, prepared: secondPrepared });
    expect(second.results[0]?.outcome).toBe("deferred");
    expect(readDeferredState("2026-09-24-stateful")).toBe('{"captured":"boot-1"}');

    // Completion removes the deferred state row in the same transaction as the marker.
    waiting = undefined;
    const thirdPrepared = await preparePlayerOneMigrations({ migrations: [migration], log: silentLog });
    const third = runPlayerOneMigrations({ migrations: [migration], log: silentLog, prepared: thirdPrepared });
    expect(third.results[0]?.outcome).toBe("ran");
    expect(readMarker("2026-09-24-stateful")).toBeDefined();
    expect(readDeferredState("2026-09-24-stateful")).toBeUndefined();
    expect(seenDeferredStates).toEqual([undefined, '{"captured":"boot-1"}', '{"captured":"boot-1"}']);

    // Clearing markers introduced after an older release also clears deferred state rows.
    const deferredOnly = testMigration("2026-09-25-deferred-only", {
      introducedIn: "4.2.5",
      deferral: () => "still waiting",
      deferredState: () => '{"captured":"stale"}',
    });
    expect(runPlayerOneMigrations({ migrations: [deferredOnly], log: silentLog }).results[0]?.outcome).toBe("deferred");
    expect(readDeferredState("2026-09-25-deferred-only")).toBe('{"captured":"stale"}');
    expect(clearPlayerOneMigrationMarkersIntroducedAfter(getPlayerOneDb(), "4.2.1", [deferredOnly])).toEqual([
      "2026-09-25-deferred-only",
    ]);
    expect(readDeferredState("2026-09-25-deferred-only")).toBeUndefined();
  });
});

describe("runPlayerOneMigrations: a marked migration an older image undid", () => {
  it("runs again under the standing marker when undone says so, and not when it says no", () => {
    claimGatewayProcessOwnership();
    let runs = 0;
    let undone = false;
    const migrations = [testMigration("2026-09-01-redo", { onRun: () => (runs += 1), undone: () => undone })];
    expect(runPlayerOneMigrations({ migrations, log: silentLog }).results[0]?.outcome).toBe("ran");
    const marker = readMarker("2026-09-01-redo");

    expect(runPlayerOneMigrations({ migrations, log: silentLog }).results[0]?.outcome).toBe("already-marked");
    expect(runs).toBe(1);

    undone = true;
    const again = runPlayerOneMigrations({ migrations, log: silentLog });

    expect(again.results[0]?.outcome).toBe("reapplied");
    expect(runs).toBe(2);
    expect(readMarker("2026-09-01-redo")).toBe(marker);
  });

  it("is never asked before the marker exists, and a check that throws runs nothing and keeps the marker", () => {
    claimGatewayProcessOwnership();
    let runs = 0;
    let asked = 0;
    const migrations = [
      testMigration("2026-09-01-undone-throws", {
        onRun: () => (runs += 1),
        undone: () => {
          asked += 1;
          throw new Error("cannot tell");
        },
      }),
    ];

    expect(runPlayerOneMigrations({ migrations, log: silentLog }).results[0]?.outcome).toBe("ran");
    expect(asked).toBe(0);
    const second = runPlayerOneMigrations({ migrations, log: silentLog });

    expect(second.results[0]).toMatchObject({ outcome: "failed", error: expect.stringContaining("cannot tell") });
    expect(runs).toBe(1);
    expect(readMarker("2026-09-01-undone-throws")).toBeDefined();
  });

  it("rolls a failed second run back and keeps the marker", () => {
    claimGatewayProcessOwnership();
    let fail = false;
    const migrations = [
      testMigration("2026-09-01-redo-fails", {
        onRun: () => {
          getPlayerOneDb().exec(`INSERT INTO r2_probe (id) VALUES ('${fail ? "second" : "first"}')`);
          if (fail) {
            throw new Error("later step");
          }
        },
        undone: () => fail,
      }),
    ];
    runPlayerOneMigrations({ migrations, log: silentLog });

    fail = true;
    const again = runPlayerOneMigrations({ migrations, log: silentLog });

    expect(again.results[0]).toMatchObject({ outcome: "failed", error: "later step" });
    expect(probeRows()).toEqual(["first"]);
    expect(readMarker("2026-09-01-redo-fails")).toBeDefined();
  });
});

describe("the retirement rule", () => {
  it("retires two releases after the one that introduced it", () => {
    expect(playerOneMigrationRetireAfter("0.3.174")).toBe("0.3.176");
    expect(playerOneMigrationRetireAfter("1.0.0")).toBe("1.0.2");
  });

  it("answers null rather than a wrong version for something it cannot read", () => {
    expect(playerOneMigrationRetireAfter("0.3.174-dev.1")).toBeNull();
    expect(playerOneMigrationRetireAfter("v0.3.174")).toBeNull();
    expect(playerOneMigrationRetireAfter("")).toBeNull();
  });
});

describe("the file-name convention", () => {
  it("accepts a dated kebab-case slug", () => {
    expect(isValidPlayerOneMigrationId("2026-09-01-example-slug")).toBe(true);
    expect(isValidPlayerOneMigrationId("2026-09-01-example")).toBe(true);
  });

  it("rejects anything the ordering could not read as a date", () => {
    expect(isValidPlayerOneMigrationId("example-slug")).toBe(false);
    expect(isValidPlayerOneMigrationId("2026-9-1-example")).toBe(false);
    expect(isValidPlayerOneMigrationId("2026-09-01")).toBe(false);
    expect(isValidPlayerOneMigrationId("2026-09-01-Example")).toBe(false);
  });
});
