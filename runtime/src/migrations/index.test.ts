import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeEasyDb, getEasyDb, setEasyDbPathForTests } from "../easy-db/database.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import {
  EASY_MIGRATION_MARKER_PREFIX,
  EASY_MIGRATIONS,
  easyMigrationMarkerKey,
  easyMigrationRetireAfter,
  isValidEasyMigrationId,
  runEasyMigrations,
} from "./index.js";
import type { EasyMigration, EasyMigrationLogger } from "./types.js";

const ownershipKey = Symbol.for("openclaw.gatewayProcessOwnership");
const ownershipStore = globalThis as Record<PropertyKey, unknown>;

const silentLog: EasyMigrationLogger = { info: () => {}, warn: () => {} };

/** A migration that records the order it ran in and can be told to fail. */
function testMigration(id: string, overrides: Partial<EasyMigration> & { onRun?: () => void } = {}): EasyMigration {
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
  const row = getEasyDb().prepare("SELECT value FROM easy_meta WHERE key = ?").get(easyMigrationMarkerKey(id)) as
    | { value?: unknown }
    | undefined;
  return typeof row?.value === "string" ? row.value : undefined;
}

function probeRows(): string[] {
  return (getEasyDb().prepare("SELECT id FROM r2_probe ORDER BY id").all() as { id: string }[]).map((row) => row.id);
}

/**
 * A database path whose parent is a FILE, so any attempt to open it throws.
 * Used to prove a code path never reached the database, rather than merely
 * asserting it wrote nothing there.
 */
function unopenableDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "easy-migrations-"));
  const file = path.join(dir, "not-a-directory");
  fs.writeFileSync(file, "");
  return path.join(file, "easy.db");
}

beforeEach(() => {
  closeEasyDb();
  getEasyDb().exec("CREATE TABLE IF NOT EXISTS r2_probe (id TEXT PRIMARY KEY)");
});

afterEach(() => {
  delete ownershipStore[ownershipKey];
  setEasyDbPathForTests(null);
  closeEasyDb();
});

describe("runEasyMigrations: gateway process only", () => {
  it("refuses outside the gateway process, without opening the database", () => {
    // Falsifiable: the path cannot be opened, so a run that reached the
    // database would come back with a failed result instead of a clean refusal.
    setEasyDbPathForTests(unopenableDbPath());
    let ran = false;
    const summary = runEasyMigrations({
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
    setEasyDbPathForTests(unopenableDbPath());
    claimGatewayProcessOwnership();
    const summary = runEasyMigrations({
      migrations: [testMigration("2026-09-01-refuses")],
      log: silentLog,
    });

    expect(summary.skippedReason).toBeNull();
    expect(summary.results).toHaveLength(1);
    expect(summary.results[0]?.outcome).toBe("failed");
    expect(summary.results[0]?.error).toBeTruthy();
  });
});

describe("runEasyMigrations: empty registry", () => {
  it("is a no-op with zero migrations, without opening the database", () => {
    setEasyDbPathForTests(unopenableDbPath());
    claimGatewayProcessOwnership();

    expect(runEasyMigrations({ migrations: [], log: silentLog })).toEqual({
      skippedReason: "no-migrations",
      results: [],
    });
  });

  it("ships with an empty registry whose entries would all be well formed", () => {
    for (const migration of EASY_MIGRATIONS) {
      expect(isValidEasyMigrationId(migration.id)).toBe(true);
      expect(easyMigrationRetireAfter(migration.introducedIn)).not.toBeNull();
    }
    expect(new Set(EASY_MIGRATIONS.map((migration) => migration.id)).size).toBe(EASY_MIGRATIONS.length);
  });
});

describe("runEasyMigrations: ordering", () => {
  it("runs in id order, not registry order", () => {
    claimGatewayProcessOwnership();
    const order: string[] = [];
    const record = (id: string) => testMigration(id, { onRun: () => order.push(id) });

    runEasyMigrations({
      migrations: [record("2026-09-03-third"), record("2026-09-01-first"), record("2026-09-02-second")],
      log: silentLog,
    });

    expect(order).toEqual(["2026-09-01-first", "2026-09-02-second", "2026-09-03-third"]);
  });

  it("reports results in the same id order it ran them in", () => {
    claimGatewayProcessOwnership();
    const summary = runEasyMigrations({
      migrations: [testMigration("2026-09-03-third"), testMigration("2026-09-01-first")],
      log: silentLog,
    });

    expect(summary.results.map((result) => result.id)).toEqual(["2026-09-01-first", "2026-09-03-third"]);
  });

  it("does not let one migration's failure stop the next", () => {
    claimGatewayProcessOwnership();
    const summary = runEasyMigrations({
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

describe("runEasyMigrations: the marker and the run are one transaction", () => {
  it("commits the work and the marker together", () => {
    claimGatewayProcessOwnership();
    const summary = runEasyMigrations({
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
    const summary = runEasyMigrations({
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

  it("marks the writer key under the one prefix, in easy_meta", () => {
    claimGatewayProcessOwnership();
    runEasyMigrations({ migrations: [testMigration("2026-09-01-key")], log: silentLog });

    const keys = (getEasyDb().prepare("SELECT key FROM easy_meta").all() as { key: string }[]).map((row) => row.key);
    expect(keys).toContain(`${EASY_MIGRATION_MARKER_PREFIX}2026-09-01-key`);
  });
});

describe("runEasyMigrations: idempotence", () => {
  it("does not run a marked migration again", () => {
    claimGatewayProcessOwnership();
    let runs = 0;
    const migrations = [testMigration("2026-09-01-once", { onRun: () => (runs += 1) })];

    expect(runEasyMigrations({ migrations, log: silentLog }).results[0]?.outcome).toBe("ran");
    const second = runEasyMigrations({ migrations, log: silentLog });

    expect(second.results[0]?.outcome).toBe("already-marked");
    expect(runs).toBe(1);
  });

  it("marks without running when verify already reports the target shape", () => {
    claimGatewayProcessOwnership();
    let runs = 0;
    const summary = runEasyMigrations({
      migrations: [testMigration("2026-09-01-fresh", { verify: () => true, onRun: () => (runs += 1) })],
      log: silentLog,
    });

    expect(summary.results[0]).toMatchObject({ outcome: "adopted", verified: true });
    expect(runs).toBe(0);
    expect(readMarker("2026-09-01-fresh")).toContain('"outcome":"adopted"');
  });

  it("keeps the marker but reports a run that verify still calls incomplete", () => {
    claimGatewayProcessOwnership();
    const summary = runEasyMigrations({
      migrations: [testMigration("2026-09-01-partial", { verify: () => false })],
      log: silentLog,
    });

    expect(summary.results[0]).toMatchObject({ outcome: "ran", verified: false });
    expect(readMarker("2026-09-01-partial")).toBeDefined();
  });
});

describe("runEasyMigrations: a deferral", () => {
  it("runs nothing and marks nothing while it says not yet, logs it as information, and runs once it says go", () => {
    claimGatewayProcessOwnership();
    let waiting: string | undefined = "the other step has not had long enough";
    let runs = 0;
    const lines: string[] = [];
    const log: EasyMigrationLogger = {
      info: (line) => lines.push(`info:${line}`),
      warn: (line) => lines.push(`warn:${line}`),
    };
    const migration = testMigration("2026-09-24-waits", { deferral: () => waiting, onRun: () => (runs += 1) });

    const first = runEasyMigrations({ migrations: [migration], log });
    expect(first.results[0]).toMatchObject({ outcome: "deferred", deferredBecause: waiting });
    expect(runs).toBe(0);
    expect(readMarker("2026-09-24-waits")).toBeUndefined();
    expect(lines).toEqual([`info:2026-09-24-waits: deferred to a later boot: ${waiting}`]);

    waiting = undefined;
    const second = runEasyMigrations({ migrations: [migration], log });
    expect(second.results[0]?.outcome).toBe("ran");
    expect(runs).toBe(1);
    expect(readMarker("2026-09-24-waits")).toBeDefined();
  });

  it("is never asked for a tenant already in the target shape, which is marked at once", () => {
    claimGatewayProcessOwnership();
    const migration = testMigration("2026-09-24-waits", { verify: () => true, deferral: () => "not yet" });
    expect(runEasyMigrations({ migrations: [migration], log: silentLog }).results[0]?.outcome).toBe("adopted");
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
    const result = runEasyMigrations({ migrations: [migration], log: silentLog }).results[0];
    expect(result).toMatchObject({ outcome: "failed", error: "cannot tell" });
    expect(runs).toBe(0);
    expect(readMarker("2026-09-24-waits")).toBeUndefined();
  });
});

describe("the retirement rule", () => {
  it("retires two releases after the one that introduced it", () => {
    expect(easyMigrationRetireAfter("0.3.174")).toBe("0.3.176");
    expect(easyMigrationRetireAfter("1.0.0")).toBe("1.0.2");
  });

  it("answers null rather than a wrong version for something it cannot read", () => {
    expect(easyMigrationRetireAfter("0.3.174-dev.1")).toBeNull();
    expect(easyMigrationRetireAfter("v0.3.174")).toBeNull();
    expect(easyMigrationRetireAfter("")).toBeNull();
  });
});

describe("the file-name convention", () => {
  it("accepts a dated kebab-case slug", () => {
    expect(isValidEasyMigrationId("2026-09-01-example-slug")).toBe(true);
    expect(isValidEasyMigrationId("2026-09-01-example")).toBe(true);
  });

  it("rejects anything the ordering could not read as a date", () => {
    expect(isValidEasyMigrationId("example-slug")).toBe(false);
    expect(isValidEasyMigrationId("2026-9-1-example")).toBe(false);
    expect(isValidEasyMigrationId("2026-09-01")).toBe(false);
    expect(isValidEasyMigrationId("2026-09-01-Example")).toBe(false);
  });
});
