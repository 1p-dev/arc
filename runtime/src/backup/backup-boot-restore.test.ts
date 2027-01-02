import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearPlayerOneMigrationMarkersIntroducedAfter, type PlayerOneMigration } from "../migrations/index.js";
import { STARTER_CHATS_PREFS_KEY } from "../ui-prefs/starter-chats.js";
import {
  RESTORE_OUTCOME_PATH,
  RESTORE_PROGRESS_TABLE,
  applyPendingRestore,
  insertRowDump,
  type ApplyPendingRestoreOptions,
  type PendingRestoreOutcome,
} from "./boot-restore.js";
import {
  PENDING_RESTORE_JOURNAL_PATH,
  restoreStagingDir,
  type PendingRestoreJournal,
  type RowDumpDatabase,
} from "./full-contracts.js";
import { SECRET_SENTINEL } from "./redact.js";
import { mergeStagedConfigKeys } from "./restore-config-merge.js";
import type { RestoreRootDirs } from "./restore-roots.js";

// The boot step of a full restore (plan: "Restore", step 5): staged files and
// snapshots move into place, config keys merge without touching agents.list or
// instance-bound paths, row dumps go in by shared columns, the markers of newer
// migrations are cleared, and a boot killed after any step is finished by the
// next one.

const IMPORT_ID = "imp1";
const RUNTIME = "0.3.300";
const quiet = { info: () => {}, warn: () => {} };

let tmp: string;
let roots: RestoreRootDirs;
let databases: Record<RowDumpDatabase, DatabaseSync>;
let liveConfig: Record<string, unknown>;

function migration(id: string, introducedIn: string): PlayerOneMigration {
  return { id, introducedIn, kind: "boot-once", run: () => {}, verify: () => true };
}
const MIGRATIONS = [
  migration("2026-08-01-old", "0.3.100"),
  migration("2026-09-01-same", "0.3.200"),
  migration("2026-09-20-newer", "0.3.250"),
];

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function staged(root: "state" | "home", rel: string): string {
  return join(root === "state" ? roots.state : roots.home, restoreStagingDir(IMPORT_ID), rel);
}

function journal(overrides: Partial<PendingRestoreJournal> = {}): PendingRestoreJournal {
  const base = restoreStagingDir(IMPORT_ID);
  const source = overrides.sourceRuntimeVersion ?? "0.3.200";
  return {
    v: 1,
    importId: IMPORT_ID,
    exportId: "exp1",
    createdAt: "2026-09-30T10:00:00.000Z",
    sourceRuntimeVersion: source,
    targetRuntimeVersion: RUNTIME,
    steps: [
      { kind: "moveFile", root: "state", from: `${base}/files/state/branding/logo.txt`, to: "branding/logo.txt" },
      { kind: "moveFile", root: "home", from: `${base}/files/home/exec-approvals.json`, to: "exec-approvals.json" }, // identity-scan-ok: backup archive root path, not a Linux user home
      { kind: "replaceDatabase", root: "state", from: `${base}/databases/state/usage.db`, to: "usage.db" },
      // The staged config also holds `gateway`, which the bundle never lists and the merge never writes.
      { kind: "mergeConfig", from: `${base}/config.json`, keys: ["ui", "agents", "models"] },
      {
        kind: "insertRows",
        database: "1p.db",
        table: "ui_preferences",
        from: `${base}/rows/1p.db/ui_preferences.jsonl`,
      },
      {
        kind: "insertRows",
        database: "orchestration.db",
        table: "backup_audit",
        from: `${base}/rows/orchestration.db/backup_audit.jsonl`,
      },
      { kind: "clearMigrationMarkers", introducedAfter: source },
    ],
    ...overrides,
  };
}

function stage(j: PendingRestoreJournal = journal()): void {
  write(staged("state", "files/state/branding/logo.txt"), "restored logo");
  write(staged("home", "files/home/exec-approvals.json"), '{"restored":true}'); // identity-scan-ok: backup archive root path, not a Linux user home
  mkdirSync(dirname(staged("state", "databases/state/usage.db")), { recursive: true });
  const snapshot = new DatabaseSync(staged("state", "databases/state/usage.db"));
  snapshot.exec(
    "CREATE TABLE usage (day TEXT PRIMARY KEY, calls INTEGER); INSERT INTO usage VALUES ('2026-09-29', 42);",
  );
  snapshot.close();
  write(
    staged("state", "config.json"),
    JSON.stringify({
      ui: { theme: "dark" },
      agents: { defaults: { model: "restored-model" }, list: [{ id: "from-archive" }] },
      gateway: { auth: { token: "source-token" } }, // secret-scan-ok: test fixture
      // An older build's archive: a redacted header, and the retired inline key
      // (a Vault reference, which redaction keeps) that the merge drops.
      models: {
        providers: {
          acme: {
            apiKey: { source: "vault", provider: "player-one", id: "fixture-acme-item" },
            headers: { "X-Tenant": SECRET_SENTINEL }, // secret-scan-ok: test fixture
            baseUrl: "https://acme.example",
          },
        },
      },
    }),
  );
  write(
    staged("state", "rows/1p.db/ui_preferences.jsonl"),
    [
      JSON.stringify({ key: "sidebar", value_json: '{"open":false}', updated_at: "2026-09-01", dropped_column: 1 }),
      JSON.stringify({ key: "density", value_json: '"compact"', updated_at: "2026-09-02" }),
    ].join("\n") + "\n",
  );
  write(
    staged("state", "rows/orchestration.db/backup_audit.jsonl"),
    [
      JSON.stringify({ id: 1, at: 100, actor: "source", action: "export.start", targetId: "e1", detailsJson: null }),
      JSON.stringify({ id: 2, at: 200, actor: "source", action: "export.ready", targetId: "e1", detailsJson: null }),
    ].join("\n") + "\n",
  );
  write(join(roots.state, PENDING_RESTORE_JOURNAL_PATH), JSON.stringify(j));
}

function seedLive(): void {
  write(join(roots.state, "branding/logo.txt"), "fresh logo");
  // A stale WAL of the file being replaced must not be replayed onto the snapshot.
  write(join(roots.state, "usage.db-wal"), "stale wal of the database being replaced");
  databases["1p.db"].exec(`
    CREATE TABLE player_one_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE ui_preferences (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO ui_preferences VALUES ('sidebar', '{"open":true}', '2026-09-30');
    INSERT INTO player_one_meta VALUES ('player_one_migration:2026-08-01-old', 'x');
    INSERT INTO player_one_meta VALUES ('player_one_migration:2026-09-01-same', 'x');
    INSERT INTO player_one_meta VALUES ('player_one_migration:2026-09-20-newer', 'x');
  `);
  databases["orchestration.db"].exec(`
    CREATE TABLE backup_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL,
      action TEXT NOT NULL, targetId TEXT NOT NULL, detailsJson TEXT);
    INSERT INTO backup_audit (at, actor, action, targetId) VALUES (900, 'target', 'import.apply', 'imp1');
  `);
  liveConfig = {
    gateway: { auth: { token: "target-token" }, port: 18789 }, // secret-scan-ok: test fixture
    agents: { defaults: { model: "fresh-model" }, list: [{ id: "main" }, { id: "restored-agent" }] },
    models: { providers: { acme: { headers: { "X-Tenant": "target-header" } } } }, // secret-scan-ok: inert fixture
  };
}

function options(extra: Partial<ApplyPendingRestoreOptions> = {}): ApplyPendingRestoreOptions {
  return {
    roots,
    runtimeVersion: RUNTIME,
    oldestMigrationRelease: async () => "0.3.100",
    mergeConfig: async (stagedConfig, keys) => mergeStagedConfigKeys(liveConfig, stagedConfig, keys),
    openDatabase: async (name) => databases[name],
    clearMarkers: async (db, release) => clearPlayerOneMigrationMarkersIntroducedAfter(db, release, MIGRATIONS),
    now: () => new Date("2026-09-30T12:00:00.000Z"),
    log: quiet,
    ...extra,
  };
}

function markers(): string[] {
  return (
    databases["1p.db"].prepare("SELECT key FROM player_one_meta ORDER BY key").all() as Array<{ key: string }>
  ).map((row) => row.key);
}

function assertFinished(): void {
  expect(readFileSync(join(roots.state, "branding/logo.txt"), "utf-8")).toBe("restored logo");
  expect(readFileSync(join(roots.home, "exec-approvals.json"), "utf-8")).toBe('{"restored":true}');
  expect(existsSync(join(roots.state, "usage.db-wal"))).toBe(false);
  const usage = new DatabaseSync(join(roots.state, "usage.db"));
  expect(usage.prepare("SELECT calls FROM usage").get()).toEqual({ calls: 42 });
  usage.close();

  expect(liveConfig.ui).toEqual({ theme: "dark" });
  // The agent applier wrote the list live; the archive's list never replaces it.
  expect(liveConfig.agents).toEqual({
    defaults: { model: "restored-model" },
    list: [{ id: "main" }, { id: "restored-agent" }],
  });
  // Instance-bound: the target's gateway config stays, the source's never lands.
  expect(liveConfig.gateway).toEqual({ auth: { token: "target-token" }, port: 18789 }); // secret-scan-ok: test fixture
  // A redacted secret keeps the live value rather than landing as the sentinel,
  // and the archive's retired inline provider key never lands (phase 7).
  expect(liveConfig.models).toEqual({
    providers: { acme: { headers: { "X-Tenant": "target-header" }, baseUrl: "https://acme.example" } }, // secret-scan-ok: inert fixture
  });

  const prefs = databases["1p.db"].prepare("SELECT key, value_json FROM ui_preferences ORDER BY key").all();
  expect(prefs).toEqual([
    { key: "density", value_json: '"compact"' },
    { key: "sidebar", value_json: '{"open":false}' },
  ]);
  const audit = databases["orchestration.db"]
    .prepare("SELECT actor, action FROM backup_audit ORDER BY at")
    .all() as Array<{ actor: string; action: string }>;
  // History rows get new ids and never overwrite the target's own entry.
  expect(audit).toEqual([
    { actor: "source", action: "export.start" },
    { actor: "source", action: "export.ready" },
    { actor: "target", action: "import.apply" },
  ]);
  expect(markers()).toEqual(["player_one_migration:2026-08-01-old", "player_one_migration:2026-09-01-same"]);

  for (const db of Object.values(databases)) {
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = ?").get(RESTORE_PROGRESS_TABLE)).toBeUndefined();
  }
  expect(existsSync(join(roots.state, PENDING_RESTORE_JOURNAL_PATH))).toBe(false);
  expect(existsSync(join(roots.state, restoreStagingDir(IMPORT_ID)))).toBe(false);
  expect(existsSync(join(roots.home, restoreStagingDir(IMPORT_ID)))).toBe(false);
}

function outcomeFile(): PendingRestoreOutcome {
  return JSON.parse(readFileSync(join(roots.state, RESTORE_OUTCOME_PATH), "utf-8")) as PendingRestoreOutcome;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "boot-restore-"));
  roots = { state: join(tmp, "state"), home: join(tmp, "home"), cfg: "state" };
  mkdirSync(roots.state, { recursive: true });
  mkdirSync(roots.home, { recursive: true });
  databases = {
    "1p.db": new DatabaseSync(join(tmp, "1p.db")),
    "orchestration.db": new DatabaseSync(join(tmp, "orchestration.db")),
  };
  seedLive();
});

afterEach(() => {
  for (const db of Object.values(databases)) {
    db.close();
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe("applyPendingRestore", () => {
  it("does nothing, and creates nothing, when no restore is pending", async () => {
    expect(await applyPendingRestore(options())).toBeNull();
    expect(existsSync(join(roots.state, ".restore"))).toBe(false);
  });

  it("moves files and snapshots into place, merges config, inserts rows, clears newer markers and retires the journal", async () => {
    stage();
    const outcome = await applyPendingRestore(options());
    expect(outcome).toMatchObject({ importId: IMPORT_ID, exportId: "exp1", ok: true, refused: null, failedSteps: [] });
    expect(outcome?.clearedMigrations).toEqual(["2026-09-20-newer"]);
    assertFinished();
    expect(outcomeFile()).toEqual(outcome);
  });

  const stepCount = journal().steps.length;
  for (let crashAfter = 0; crashAfter < stepCount; crashAfter++) {
    it(`finishes on the next boot when the boot is killed after step ${crashAfter}`, async () => {
      stage();
      const killed = await applyPendingRestore(
        options({
          afterStep: (index) => {
            if (index === crashAfter) {
              throw new Error("killed");
            }
          },
        }),
      );
      // Stopped part-way: no outcome yet, and the journal is still there.
      expect(killed).toBeNull();
      expect(existsSync(join(roots.state, PENDING_RESTORE_JOURNAL_PATH))).toBe(true);

      const outcome = await applyPendingRestore(options());
      expect(outcome?.ok).toBe(true);
      expect(outcome?.failedSteps).toEqual([]);
      // Exactly one copy of each row: the step that committed before the kill
      // is not inserted twice.
      assertFinished();
    });
  }

  it("only tidies up when the boot was killed after every step had run", async () => {
    stage();
    const done: PendingRestoreOutcome = {
      v: 1,
      importId: IMPORT_ID,
      exportId: "exp1",
      ok: true,
      refused: null,
      detail: null,
      failedSteps: [],
      clearedMigrations: ["2026-09-20-newer"],
      finishedAt: "2026-09-30T11:00:00.000Z",
    };
    write(join(roots.state, `.restore/${IMPORT_ID}.done`), JSON.stringify(done));
    databases["1p.db"].exec(`CREATE TABLE ${RESTORE_PROGRESS_TABLE} (importId TEXT, step INTEGER, doneAt INTEGER)`);
    const outcome = await applyPendingRestore(options());
    expect(outcome).toEqual(done);
    // Nothing re-ran: the staged file was never moved.
    expect(readFileSync(join(roots.state, "branding/logo.txt"), "utf-8")).toBe("fresh logo");
    expect(existsSync(join(roots.state, PENDING_RESTORE_JOURNAL_PATH))).toBe(false);
    expect(existsSync(join(roots.state, `.restore/${IMPORT_ID}.done`))).toBe(false);
    expect(
      databases["1p.db"].prepare("SELECT name FROM sqlite_master WHERE name = ?").get(RESTORE_PROGRESS_TABLE),
    ).toBeUndefined();
  });

  it("reports a step that fails for good, applies the rest and does not retry forever", async () => {
    stage();
    write(staged("state", "rows/1p.db/ui_preferences.jsonl"), "{not json\n");
    const outcome = await applyPendingRestore(options());
    expect(outcome?.ok).toBe(false);
    expect(outcome?.failedSteps.map((step) => step.kind)).toEqual(["insertRows"]);
    expect(readFileSync(join(roots.state, "branding/logo.txt"), "utf-8")).toBe("restored logo");
    // The failed dump rolled back whole: the target's own row is untouched.
    expect(databases["1p.db"].prepare("SELECT value_json FROM ui_preferences WHERE key = 'sidebar'").get()).toEqual({
      value_json: '{"open":true}',
    });
    expect(existsSync(join(roots.state, PENDING_RESTORE_JOURNAL_PATH))).toBe(false);
    expect(await applyPendingRestore(options())).toBeNull();
  });

  const refusals: Array<[PendingRestoreOutcome["refused"], Partial<PendingRestoreJournal>]> = [
    ["runtime_changed", { targetRuntimeVersion: "0.3.299" }],
    ["too_new", { sourceRuntimeVersion: "0.3.301" }],
    ["too_old", { sourceRuntimeVersion: "0.3.99" }],
  ];
  it.each(refusals)("refuses a %s journal by name and applies nothing", async (refused, override) => {
    stage(journal(override));
    const outcome = await applyPendingRestore(options());
    expect(outcome).toMatchObject({ ok: false, refused });
    expect(outcome?.detail).toBeTruthy();
    expect(readFileSync(join(roots.state, "branding/logo.txt"), "utf-8")).toBe("fresh logo");
    expect(liveConfig.ui).toBeUndefined();
    expect(markers()).toHaveLength(3);
    expect(existsSync(join(roots.state, PENDING_RESTORE_JOURNAL_PATH))).toBe(false);
    expect(existsSync(join(roots.state, ".restore/pending.refused.json"))).toBe(true);
    expect(existsSync(join(roots.state, restoreStagingDir(IMPORT_ID)))).toBe(false);
    expect(outcomeFile().refused).toBe(refused);
  });

  it("accepts an archive from the oldest release a registered migration still carries", async () => {
    stage(journal({ sourceRuntimeVersion: "0.3.100" }));
    const outcome = await applyPendingRestore(options());
    expect(outcome?.ok).toBe(true);
    expect(outcome?.clearedMigrations).toEqual(["2026-09-01-same", "2026-09-20-newer"]);
  });

  it("finishes an unstamped build's restore of its own backup, re-checking every migration", async () => {
    // `0.0.0` is what a build nothing stamped reports: a dev checkout, the two-instance test.
    stage(journal({ sourceRuntimeVersion: "0.0.0", targetRuntimeVersion: "0.0.0" }));
    const outcome = await applyPendingRestore(options({ runtimeVersion: "0.0.0" }));
    expect(outcome).toMatchObject({ ok: true, refused: null });
    expect(outcome?.clearedMigrations).toEqual(["2026-08-01-old", "2026-09-01-same", "2026-09-20-newer"]);
  });

  it("refuses a step whose source is outside this restore's staging", async () => {
    stage(
      journal({
        steps: [{ kind: "moveFile", root: "state", from: "branding/logo.txt", to: "stolen.txt" }],
      }),
    );
    const outcome = await applyPendingRestore(options());
    expect(outcome?.failedSteps).toHaveLength(1);
    expect(existsSync(join(roots.state, "stolen.txt"))).toBe(false);
  });

  it("refuses, before touching anything, every step the census does not give the instance part", async () => {
    const base = restoreStagingDir(IMPORT_ID);
    write(staged("state", "files/state/devices/paired.json"), '{"devices":["source"]}');
    write(staged("state", "files/state/vault.db"), "a vault file");
    write(staged("state", "databases/state/1p.db"), "a whole database");
    write(staged("state", "rows/1p.db/player_one_meta.jsonl"), `${JSON.stringify({ key: "k", value: "v" })}\n`);
    write(staged("state", "config.json"), JSON.stringify({ gateway: { auth: { token: "source" } } })); // secret-scan-ok: test fixture
    write(join(roots.state, "devices/paired.json"), '{"devices":["target"]}');
    stage(
      journal({
        steps: [
          {
            kind: "moveFile",
            root: "state",
            from: `${base}/files/state/devices/paired.json`,
            to: "devices/paired.json",
          },
          { kind: "moveFile", root: "state", from: `${base}/files/state/vault.db`, to: "vault.db" },
          { kind: "replaceDatabase", root: "state", from: `${base}/databases/state/1p.db`, to: "1p.db" },
          {
            kind: "insertRows",
            database: "1p.db",
            table: "player_one_meta",
            from: `${base}/rows/1p.db/player_one_meta.jsonl`,
          },
          { kind: "mergeConfig", from: `${base}/config.json`, keys: ["gateway"] },
          { kind: "mergeConfig", from: `${base}/config.json`, keys: ["__proto__"] },
        ],
      }),
    );
    const outcome = await applyPendingRestore(options());
    expect(outcome?.failedSteps.map((step) => step.error)).toEqual(
      Array.from({ length: 6 }, () => expect.stringContaining("restore step refused")),
    );
    expect(readFileSync(join(roots.state, "devices/paired.json"), "utf-8")).toBe('{"devices":["target"]}');
    expect(existsSync(join(roots.state, "vault.db"))).toBe(false);
    expect(existsSync(join(roots.state, "1p.db"))).toBe(false);
    expect(markers()).toHaveLength(3);
    expect(liveConfig.gateway).toEqual({ auth: { token: "target-token" }, port: 18789 }); // secret-scan-ok: test fixture
  });

  it("never moves a file through a link inside a root", async () => {
    const outside = join(tmp, "outside");
    mkdirSync(outside, { recursive: true });
    rmSync(join(roots.state, "branding"), { recursive: true, force: true });
    symlinkSync(outside, join(roots.state, "branding"));
    stage();
    const outcome = await applyPendingRestore(options());
    expect(outcome?.failedSteps.map((step) => step.index)).toEqual([0]);
    expect(outcome?.failedSteps[0].error).toContain("passes through a link");
    expect(existsSync(join(outside, "logo.txt"))).toBe(false);
  });

  it("clears target starter-chat state on an older full restore that has no ui_preferences step at all", async () => {
    const db = databases["1p.db"];
    db.prepare("INSERT INTO ui_preferences VALUES (?, ?, ?)").run(
      STARTER_CHATS_PREFS_KEY,
      JSON.stringify({ v: 1, enabled: true, used: [], dismissed: false }),
      "2026-12-26T00:00:00.000Z",
    );
    const noPrefsJournal = journal({
      steps: journal().steps.filter((step) => !(step.kind === "insertRows" && step.table === "ui_preferences")),
    });
    stage(noPrefsJournal);
    const outcome = await applyPendingRestore(options());
    expect(outcome?.ok).toBe(true);
    expect(
      db.prepare("SELECT value_json FROM ui_preferences WHERE key = ?").get(STARTER_CHATS_PREFS_KEY),
    ).toBeUndefined();
    expect(db.prepare("SELECT value_json FROM ui_preferences WHERE key = 'sidebar'").get()).toEqual({
      value_json: '{"open":true}',
    });
  });

  it("replays a current backup's starter-chat state and keeps it across a mid-restore crash after ui_preferences", async () => {
    const db = databases["1p.db"];
    db.prepare("INSERT INTO ui_preferences VALUES (?, ?, ?)").run(
      STARTER_CHATS_PREFS_KEY,
      JSON.stringify({ v: 1, enabled: true, used: [], dismissed: false }),
      "2026-12-26T00:00:00.000Z",
    );
    const restoredValue = JSON.stringify({ v: 1, enabled: true, used: ["check-email"], dismissed: true });
    stage();
    write(
      staged("state", "rows/1p.db/ui_preferences.jsonl"),
      [
        JSON.stringify({ key: "sidebar", value_json: '{"open":false}', updated_at: "2026-09-01" }),
        JSON.stringify({
          key: STARTER_CHATS_PREFS_KEY,
          value_json: restoredValue,
          updated_at: "2026-12-25T12:00:00.000Z",
        }),
      ].join("\n") + "\n",
    );
    const uiPrefsIndex = journal().steps.findIndex(
      (step) => step.kind === "insertRows" && step.table === "ui_preferences",
    );
    const killed = await applyPendingRestore(
      options({
        afterStep: (index) => {
          if (index === uiPrefsIndex) {
            throw new Error("killed");
          }
        },
      }),
    );
    expect(killed).toBeNull();
    expect(db.prepare("SELECT value_json FROM ui_preferences WHERE key = ?").get(STARTER_CHATS_PREFS_KEY)).toEqual({
      value_json: restoredValue,
    });

    const outcome = await applyPendingRestore(options());
    expect(outcome?.ok).toBe(true);
    expect(db.prepare("SELECT value_json FROM ui_preferences WHERE key = ?").get(STARTER_CHATS_PREFS_KEY)).toEqual({
      value_json: restoredValue,
    });
  });

  it("does not clear starter-chat state on a resumed restore when the ui_preferences step is already marked done", async () => {
    const db = databases["1p.db"];
    const restoredValue = JSON.stringify({ v: 1, enabled: true, used: ["check-email"], dismissed: false });
    db.prepare("INSERT INTO ui_preferences VALUES (?, ?, ?)").run(
      STARTER_CHATS_PREFS_KEY,
      restoredValue,
      "2026-12-25T12:00:00.000Z",
    );
    const j = journal();
    const uiPrefsIndex = j.steps.findIndex((step) => step.kind === "insertRows" && step.table === "ui_preferences");
    db.exec(
      `CREATE TABLE IF NOT EXISTS ${RESTORE_PROGRESS_TABLE} (
         importId TEXT NOT NULL,
         step     INTEGER NOT NULL,
         doneAt   INTEGER NOT NULL,
         PRIMARY KEY (importId, step)
       )`,
    );
    db.prepare(`INSERT INTO ${RESTORE_PROGRESS_TABLE} (importId, step, doneAt) VALUES (?, ?, ?)`).run(
      IMPORT_ID,
      uiPrefsIndex,
      Date.now(),
    );
    stage(j);
    const outcome = await applyPendingRestore(options());
    expect(outcome?.ok).toBe(true);
    expect(db.prepare("SELECT value_json FROM ui_preferences WHERE key = ?").get(STARTER_CHATS_PREFS_KEY)).toEqual({
      value_json: restoredValue,
    });
  });

  it("leaves target starter-chat state intact when a restore is refused before running", async () => {
    const db = databases["1p.db"];
    const targetValue = JSON.stringify({ v: 1, enabled: true, used: [], dismissed: false });
    db.prepare("INSERT INTO ui_preferences VALUES (?, ?, ?)").run(
      STARTER_CHATS_PREFS_KEY,
      targetValue,
      "2026-12-26T00:00:00.000Z",
    );
    stage(journal({ sourceRuntimeVersion: "9.9.9" }));
    const outcome = await applyPendingRestore(options());
    expect(outcome?.refused).toBe("too_new");
    expect(db.prepare("SELECT value_json FROM ui_preferences WHERE key = ?").get(STARTER_CHATS_PREFS_KEY)).toEqual({
      value_json: targetValue,
    });
  });
});

describe("insertRowDump", () => {
  it("writes a dumped blob as bytes, not as its JSON wrapper", async () => {
    const db = databases["1p.db"];
    db.exec("CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB)");
    const dump = join(tmp, "blobs.jsonl");
    writeFileSync(
      dump,
      `${JSON.stringify({ id: "b1", data: { $base64: Buffer.from("hello").toString("base64") } })}\n`,
    );
    await insertRowDump(db, IMPORT_ID, 0, "blobs", dump);
    const row = db.prepare("SELECT data FROM blobs WHERE id = 'b1'").get() as { data: Uint8Array };
    expect(Buffer.from(row.data).toString()).toBe("hello");
  });
});

describe("mergeStagedConfigKeys", () => {
  it("never reaches an object's prototype, at any depth", () => {
    const staged = JSON.parse(
      '{"ui":{"theme":"dark","__proto__":{"polluted":true}},"__proto__":{"polluted":true},"constructor":{"x":1}}',
    ) as Record<string, unknown>;
    const live: Record<string, unknown> = {};
    mergeStagedConfigKeys(live, staged, ["ui", "__proto__", "constructor"]);
    expect(live).toEqual({ ui: { theme: "dark" } });
    expect(Object.getPrototypeOf(live)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(live.ui)).toBe(Object.prototype);
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
    expect((live.ui as { polluted?: unknown }).polluted).toBeUndefined();
  });

  it("never writes the redaction sentinel: a redacted value keeps the target's, or is dropped", () => {
    // A provider's header is the model-provider secret sample: its inline
    // apiKey is retired and stripped on restore (one-provider-connection, phase 7).
    const live: Record<string, unknown> = {
      models: { providers: { acme: { headers: { "X-Tenant": "target-header" } } } }, // secret-scan-ok: inert fixture
      env: { vars: { KEEP: "target" } },
      tools: { web: { keys: ["target-a"] } },
    };
    mergeStagedConfigKeys(
      live,
      {
        models: {
          providers: {
            acme: { headers: { "X-Tenant": SECRET_SENTINEL }, baseUrl: "https://acme.example" }, // secret-scan-ok: test credential plumbing
            other: { headers: { "X-Tenant": SECRET_SENTINEL } }, // secret-scan-ok: test credential plumbing
          },
        },
        env: SECRET_SENTINEL,
        tools: { web: { keys: [SECRET_SENTINEL, SECRET_SENTINEL] }, search: { keys: [SECRET_SENTINEL, "plain"] } },
        plugins: { entries: { x: { token: SECRET_SENTINEL } } },
      },
      ["models", "env", "tools", "plugins"],
    );
    expect(live).toEqual({
      models: {
        providers: {
          acme: { headers: { "X-Tenant": "target-header" }, baseUrl: "https://acme.example" }, // secret-scan-ok: inert fixture
          other: { headers: {} },
        },
      },
      env: { vars: { KEEP: "target" } },
      tools: { web: { keys: ["target-a"] }, search: { keys: ["plain"] } },
      plugins: { entries: { x: {} } },
    });
    expect(JSON.stringify(live)).not.toContain(SECRET_SENTINEL);
  });

  it("replaces carried keys, keeps agents.list and instance-bound paths, and ignores keys the archive lacks", () => {
    const live: Record<string, unknown> = {
      gateway: { port: 1 },
      agents: { list: [{ id: "main" }] },
      channels: { telegram: { enabled: true } },
    };
    mergeStagedConfigKeys(live, { agents: { defaults: { x: 1 } }, gateway: { port: 2 }, tools: { a: 1 } }, [
      "agents",
      "gateway",
      "tools",
      "channels",
    ]);
    expect(live).toEqual({
      gateway: { port: 1 },
      agents: { defaults: { x: 1 }, list: [{ id: "main" }] },
      channels: { telegram: { enabled: true } },
      tools: { a: 1 },
    });
    // Idempotent: the same merge again changes nothing.
    const again = structuredClone(live);
    mergeStagedConfigKeys(again, { agents: { defaults: { x: 1 } }, gateway: { port: 2 }, tools: { a: 1 } }, [
      "agents",
      "gateway",
      "tools",
    ]);
    expect(again).toEqual(live);
  });

  it("drops memory search's retired key settings from an older build's archive, so the merge still applies", () => {
    const live: Record<string, unknown> = { agents: { list: [{ id: "main" }] } };
    const staged = {
      agents: {
        defaults: {
          memorySearch: {
            provider: "gemini",
            remote: {
              apiKey: { source: "vault", provider: "player-one", id: "fixture-item" },
              baseUrl: "https://proxy.example/v1",
              batch: { enabled: true },
            },
          },
        },
      },
    };
    mergeStagedConfigKeys(live, staged, ["agents"]);
    expect(live).toEqual({
      agents: {
        defaults: { memorySearch: { provider: "gemini", remote: { batch: { enabled: true } } } },
        list: [{ id: "main" }],
      },
    });
    // The archive itself is read, never changed.
    expect(staged.agents.defaults.memorySearch.remote.apiKey).toEqual({
      source: "vault",
      provider: "player-one",
      id: "fixture-item",
    });
  });

  it("drops web search's retired key and endpoint settings from an older build's archive, so the merge still applies", () => {
    const vaultRef = { source: "vault", provider: "player-one", id: "fixture-search-item" };
    const live: Record<string, unknown> = {};
    const staged = {
      tools: {
        web: {
          search: { provider: "gemini", apiKey: "fixture-inert-key", gemini: { apiKey: vaultRef, model: "m" } }, // secret-scan-ok: inert fixture
          fetch: { firecrawl: { apiKey: vaultRef, baseUrl: "https://proxy.example", onlyMainContent: true } },
        },
      },
      plugins: {
        entries: {
          tavily: { enabled: true, config: { webSearch: { apiKey: vaultRef } } },
          perplexity: { config: { webSearch: { apiKey: "fixture-inert-key", model: "sonar" } } }, // secret-scan-ok: inert fixture
          brave: { config: { webSearch: { baseUrl: "https://proxy.example", mode: "web" } } },
        },
      },
    };
    mergeStagedConfigKeys(live, staged, ["tools", "plugins"]);
    expect(live).toEqual({
      tools: {
        web: {
          search: { provider: "gemini", gemini: { model: "m" } },
          fetch: { firecrawl: { onlyMainContent: true } },
        },
      },
      plugins: {
        entries: {
          tavily: { enabled: true, config: {} },
          perplexity: { config: {} },
          brave: { config: { webSearch: { mode: "web" } } },
        },
      },
    });
    // The archive itself is read, never changed.
    expect(staged.plugins.entries.tavily.config.webSearch.apiKey).toEqual(vaultRef);
    expect(staged.tools.web.search.apiKey).toBe("fixture-inert-key");
  });

  it("drops media's and image generation's retired endpoint and header settings from an older build's archive", () => {
    const live: Record<string, unknown> = {};
    const staged = {
      tools: {
        media: {
          audio: {
            language: "de",
            baseUrl: "https://proxy.example",
            models: [{ provider: "deepgram", headers: { "X-Token": "fixture-inert-token" } }], // secret-scan-ok: inert fixture
          },
        },
      },
      models: {
        providers: {
          myimages: { baseUrl: "https://a.example/v1", imageBaseUrl: "https://proxy.example/v1", models: [] },
        },
      },
    };
    mergeStagedConfigKeys(live, staged, ["tools", "models"]);
    expect(live).toEqual({
      tools: { media: { audio: { language: "de", models: [{ provider: "deepgram" }] } } },
      models: { providers: { myimages: { baseUrl: "https://a.example/v1", models: [] } } },
    });
    // The archive itself is read, never changed.
    expect(staged.tools.media.audio.baseUrl).toBe("https://proxy.example");
    expect(staged.models.providers.myimages.imageBaseUrl).toBe("https://proxy.example/v1");
  });
});
