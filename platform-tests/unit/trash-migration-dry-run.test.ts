import crypto from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path, { dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const cliPath = path.join(repoRoot, "scripts", "trash-migration-dry-run.mjs");
const temporaryDirectories: string[] = [];
type TextSpawnResult = ReturnType<typeof spawnSync> & { stdout: string; stderr: string };

type DryRunReport = {
  schemaVersion: number;
  readOnly: boolean;
  complete: boolean;
  migrationReady: boolean;
  sources: Record<
    string,
    {
      present: boolean;
      readable: boolean;
      recognizedTables: string[];
      rows: number;
    }
  >;
  sessionStores: {
    complete: boolean;
    issues: string[];
    targets: Array<{
      idHash: string;
      agentCount: number;
      namespaceRows: number | null;
      migrationMarker: "absent" | "valid" | "invalid" | "unknown";
      legacySource: "none" | "sessions_json" | "premigration_backup" | "both";
      issues: string[];
    }>;
  };
  totals: {
    candidates: number;
    runtimeRows: number;
    legacyCatalogueRows: number;
    playerOneCatalogueRows: number;
    legacyTombstones: number;
    interruptedArchives: number;
    existingTrash: number;
    transcriptVariants: { live: number; deleted: number; reset: number; malformed: number };
    sessionStoreTargets: number;
    uniqueSessionStores: number;
    sessionStoreScans: number;
    transcriptDirectoriesDiscovered: number;
    transcriptDirectoriesScanned: number;
    rootsBlocked: number;
  };
  classifications: Record<string, number>;
  items?: Array<{
    idHash: string;
    classification: string;
    reasons: string[];
    childHashes: string[];
  }>;
};

function temporaryState(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "player-one-trash-dry-run-"));
  temporaryDirectories.push(directory);
  return directory;
}

function redacted(value: string): string {
  return crypto
    .createHash("sha256")
    .update(`trash-migration-dry-run\0${value}`)
    .digest("hex")
    .slice(0, 20);
}

function createRuntimeDatabase(
  stateDir: string,
  rows: Array<{
    key: string;
    sessionId: string;
    agentId?: string;
    namespace?: string;
    sessionFile?: string;
    children?: string[];
    parent?: string;
  }>,
): void {
  const database = new DatabaseSync(path.join(stateDir, "sessions.db"));
  database.exec(`
    CREATE TABLE sessions (
      agent_id TEXT NOT NULL,
      session_key TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      data_json TEXT NOT NULL,
      PRIMARY KEY (agent_id, session_key)
    );
    CREATE TABLE sessions_meta (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    )
  `);
  const insert = database.prepare(
    "INSERT INTO sessions (agent_id, session_key, updated_at, data_json) VALUES (?, ?, ?, ?)",
  );
  for (const row of rows) {
    insert.run(
      row.namespace ?? row.agentId ?? "main",
      row.key,
      1,
      JSON.stringify({
        sessionId: row.sessionId,
        ...(row.sessionFile ? { sessionFile: row.sessionFile } : {}),
        childSessionKeys: row.children ?? [],
        ...(row.parent ? { spawnedBy: row.parent } : {}),
      }),
    );
  }
  database.close();
}

function sessionStorePath(stateDir: string, agentId = "main"): string {
  return path.join(stateDir, "agents", agentId, "sessions", "sessions.json");
}

function writeSessionStoreSource(
  stateDir: string,
  options: { agentId?: string; live?: Buffer; backup?: Buffer },
): { livePath: string; backupPath: string } {
  const livePath = sessionStorePath(stateDir, options.agentId);
  const backupPath = `${livePath}.premigration.bak`;
  mkdirSync(path.dirname(livePath), { recursive: true });
  if (options.live) writeFileSync(livePath, options.live);
  if (options.backup) writeFileSync(backupPath, options.backup);
  return { livePath, backupPath };
}

function seedRawMigrationMarker(stateDir: string, namespace: string, valueJson: string): void {
  const database = new DatabaseSync(path.join(stateDir, "sessions.db"));
  database
    .prepare("INSERT INTO sessions_meta (key, value_json) VALUES (?, ?)")
    .run(`migrated_from_json:${namespace}`, valueJson);
  database.close();
}

function createLegacyDatabase(
  stateDir: string,
  rows: Array<{
    key: string;
    sessionId: string;
    agentId?: string;
    deleted?: boolean;
    title: string;
  }>,
): void {
  mkdirSync(path.join(stateDir, "jobs"), { recursive: true });
  const database = new DatabaseSync(path.join(stateDir, "jobs", "orchestration.db"));
  database.exec(`
    CREATE TABLE session_index (
      sessionKey TEXT PRIMARY KEY,
      sessionId TEXT NOT NULL,
      agentId TEXT NOT NULL,
      title TEXT,
      deletedAt TEXT
    );
    CREATE TABLE trash_index (
      entityType TEXT NOT NULL,
      entityKey TEXT NOT NULL,
      parentKey TEXT,
      parentRelation TEXT,
      title TEXT,
      deletedAt TEXT NOT NULL,
      PRIMARY KEY (entityType, entityKey)
    )
  `);
  const insert = database.prepare(
    "INSERT INTO session_index (sessionKey, sessionId, agentId, title, deletedAt) VALUES (?, ?, ?, ?, ?)",
  );
  for (const row of rows) {
    insert.run(
      row.key,
      row.sessionId,
      row.agentId ?? "main",
      row.title,
      row.deleted ? "2026-07-18T10:00:00.000Z" : null,
    );
  }
  database.close();
}

function writeConfig(stateDir: string, content: string): string {
  const configPath = path.join(stateDir, "1p.json");
  writeFileSync(configPath, content, "utf8");
  return configPath;
}

function createPlayerOneDatabase(
  stateDir: string,
  chats: Array<{
    key: string;
    sessionId: string;
    title: string;
  }>,
  trash: Array<{
    key: string;
    sessionId: string;
    children?: string[];
    title: string;
  }>,
): void {
  const database = new DatabaseSync(path.join(stateDir, "1p.db"));
  database.exec(`
    CREATE TABLE chats (
      sessionKey TEXT PRIMARY KEY,
      sessionId TEXT NOT NULL,
      agentId TEXT NOT NULL,
      title TEXT
    );
    CREATE TABLE trash_items (
      entityType TEXT NOT NULL,
      entityKey TEXT NOT NULL,
      parentKey TEXT,
      parentRelation TEXT,
      title TEXT,
      deletedAt TEXT NOT NULL,
      snapshotJson TEXT NOT NULL,
      PRIMARY KEY (entityType, entityKey)
    )
  `);
  const insertChat = database.prepare(
    "INSERT INTO chats (sessionKey, sessionId, agentId, title) VALUES (?, ?, ?, ?)",
  );
  for (const chat of chats) insertChat.run(chat.key, chat.sessionId, "main", chat.title);
  const insertTrash = database.prepare(
    `INSERT INTO trash_items
      (entityType, entityKey, parentKey, parentRelation, title, deletedAt, snapshotJson)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const item of trash) {
    insertTrash.run(
      "chat",
      item.key,
      null,
      null,
      item.title,
      "2026-07-18T10:00:00.000Z",
      JSON.stringify({
        sessionId: item.sessionId,
        agentId: "main",
        childSessionKeys: item.children ?? [],
      }),
    );
  }
  database.close();
}

function writeTranscript(
  stateDir: string,
  sessionId: string,
  options: {
    kind?: "live" | "deleted" | "reset";
    headerId?: string;
    headerTimestamp?: string;
    archiveStamp?: string;
    directory?: string;
    agentId?: string;
    secret: string;
  },
): void {
  const directory =
    options.directory ?? path.join(stateDir, "agents", options.agentId ?? "main", "sessions");
  mkdirSync(directory, { recursive: true });
  const suffix =
    options.kind && options.kind !== "live"
      ? `.${options.kind}.${options.archiveStamp ?? "2026-07-18T10-00-00.000Z"}`
      : "";
  const filename = `${sessionId}.jsonl${suffix}`;
  writeFileSync(
    path.join(directory, filename),
    `${JSON.stringify({
      type: "session",
      id: options.headerId ?? sessionId,
      timestamp: options.headerTimestamp ?? "2026-07-18T09:00:00.000Z",
    })}\n` + `${JSON.stringify({ type: "message", content: options.secret })}\n`,
    "utf8",
  );
}

function snapshotFiles(root: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const visit = (directory: string): void => {
    for (const name of readdirSync(directory).sort()) {
      const absolute = path.join(directory, name);
      const relative = path.relative(root, absolute).replaceAll("\\", "/");
      const stat = statSync(absolute);
      if (stat.isDirectory()) visit(absolute);
      else if (stat.isFile()) files.set(relative, readFileSync(absolute));
    }
  };
  visit(root);
  return files;
}

function runCli(stateDir: string, extraArgs: string[] = []): TextSpawnResult {
  return spawnSync(
    process.execPath,
    ["--no-warnings", cliPath, "--state-dir", stateDir, "--include-items", ...extraArgs],
    {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, PLAYER_ONE_STATE_DIR: stateDir, PLAYER_ONE_HOME: stateDir },
    },
  ) as TextSpawnResult;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("Trash migration dry-run", () => {
  it("reconciles both catalogues, archives, typed Trash and child links without changing a byte", () => {
    const stateDir = temporaryState();
    const rows = {
      active: { key: "session-active-private", sessionId: "sid-active-private" },
      trash: { key: "session-trash-private", sessionId: "sid-trash-private" },
      stale: { key: "session-stale-private", sessionId: "sid-stale-private" },
      interrupted: { key: "session-interrupted-private", sessionId: "sid-interrupted-private" },
      orphan: { key: "session-orphan-private", sessionId: "sid-orphan-private" },
      mismatch: { key: "session-mismatch-private", sessionId: "sid-mismatch-private" },
      root: { key: "session-root-private", sessionId: "sid-root-private" },
      child: { key: "session-child-private", sessionId: "sid-child-private" },
    };
    const secrets = {
      title: "PRIVATE TITLE MUST NOT LEAK",
      message: "PRIVATE TRANSCRIPT CONTENT MUST NOT LEAK",
    };

    createRuntimeDatabase(stateDir, [
      rows.active,
      rows.trash,
      rows.orphan,
      rows.mismatch,
      { ...rows.root, children: [rows.child.key] },
      rows.child,
    ]);
    createLegacyDatabase(stateDir, [
      { ...rows.active, title: secrets.title },
      { ...rows.trash, title: secrets.title },
      { ...rows.stale, title: secrets.title, deleted: true },
      { ...rows.interrupted, title: secrets.title },
      { ...rows.orphan, title: secrets.title },
      { ...rows.mismatch, title: secrets.title },
      { ...rows.root, title: secrets.title },
      { ...rows.child, title: secrets.title },
    ]);
    createPlayerOneDatabase(
      stateDir,
      [rows.active, rows.orphan, rows.mismatch, rows.child].map((row) => ({
        ...row,
        title: secrets.title,
      })),
      [
        { ...rows.trash, title: secrets.title },
        { ...rows.root, children: [rows.child.key], title: secrets.title },
      ],
    );
    writeTranscript(stateDir, rows.active.sessionId, { secret: secrets.message });
    writeTranscript(stateDir, rows.trash.sessionId, { secret: secrets.message });
    writeTranscript(stateDir, rows.interrupted.sessionId, {
      kind: "deleted",
      secret: secrets.message, // secret-scan-ok: redaction fixture
    });
    writeTranscript(stateDir, rows.mismatch.sessionId, {
      headerId: "different-private-session-id",
      secret: secrets.message, // secret-scan-ok: redaction fixture
    });
    writeTranscript(stateDir, rows.root.sessionId, { secret: secrets.message });
    writeTranscript(stateDir, rows.child.sessionId, { secret: secrets.message });

    const before = snapshotFiles(stateDir);
    const first = runCli(stateDir);
    const afterFirst = snapshotFiles(stateDir);
    const second = runCli(stateDir);
    const afterSecond = snapshotFiles(stateDir);

    expect(first.status).toBe(1);
    expect(first.stderr).toBe("");
    expect(second.status).toBe(1);
    expect(second.stderr).toBe("");
    expect(second.stdout).toBe(first.stdout);
    expect(afterFirst).toEqual(before);
    expect(afterSecond).toEqual(before);

    const report = JSON.parse(first.stdout) as DryRunReport;
    expect(report.schemaVersion).toBe(3);
    expect(report.readOnly).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.migrationReady).toBe(false);
    expect(report.sources.sessionsDb.recognizedTables).toEqual(["sessions", "sessions_meta"]);
    expect(report.sources.playerOneDb.recognizedTables).toEqual(["chats", "trash_items"]);
    expect(report.sources.orchestrationDb.recognizedTables).toEqual([
      "session_index",
      "trash_index",
    ]);
    expect(report.totals).toMatchObject({
      candidates: 8,
      runtimeRows: 6,
      legacyCatalogueRows: 8,
      playerOneCatalogueRows: 4,
      legacyTombstones: 1,
      interruptedArchives: 1,
      existingTrash: 2,
      rootsBlocked: 1,
      transcriptVariants: { live: 5, deleted: 1, reset: 0, malformed: 0 },
    });
    expect(report.classifications).toEqual({
      safe_trash: 2,
      stale_absent: 1,
      active: 2,
      recoverable_orphan: 1,
      conflict: 2,
      probe_error: 0,
    });

    const rootItem = report.items?.find((item) => item.idHash === redacted(rows.root.key));
    expect(rootItem).toMatchObject({
      classification: "conflict",
      reasons: expect.arrayContaining(["blocked_descendant"]),
      childHashes: [redacted(rows.child.key)],
    });
    const mismatchItem = report.items?.find((item) => item.idHash === redacted(rows.mismatch.key));
    expect(mismatchItem).toMatchObject({
      classification: "conflict",
      reasons: expect.arrayContaining(["transcript_header_mismatch"]),
    });

    expect(first.stdout).not.toContain(stateDir);
    expect(first.stdout).not.toContain(secrets.title);
    expect(first.stdout).not.toContain(secrets.message);
    expect(first.stdout).not.toContain(rows.active.key);
    expect(first.stdout).not.toContain(rows.active.sessionId);
    expect(
      [...afterSecond.keys()].some((name) => name.endsWith("-wal") || name.endsWith("-shm")),
    ).toBe(false);
  });

  it("discovers one shared custom store and keeps canonical agent ownership", () => {
    const stateDir = temporaryState();
    const sharedDirectory = path.join(stateDir, "custom-session-store");
    const sharedStore = path.join(sharedDirectory, "sessions.json");
    const main = { key: "agent:main:shared-main", sessionId: "shared-main-generation" };
    const passthrough = {
      key: "agent:passthrough:shared-passthrough",
      sessionId: "shared-passthrough-generation",
    };
    writeConfig(
      stateDir,
      `{
        // JSON5 is the runtime's native config format.
        session: { store: ${JSON.stringify(sharedStore)}, },
        agents: { list: [{ id: "main", default: true }, { id: "passthrough" }], },
      }`,
    );
    createRuntimeDatabase(stateDir, [
      { ...main, namespace: sharedDirectory },
      { ...passthrough, namespace: sharedDirectory },
    ]);
    createLegacyDatabase(stateDir, [
      { ...main, title: "main" },
      { ...passthrough, agentId: "passthrough", title: "passthrough" },
    ]);
    writeTranscript(stateDir, main.sessionId, { directory: sharedDirectory, secret: "main" });
    writeTranscript(stateDir, passthrough.sessionId, {
      directory: sharedDirectory,
      secret: "passthrough",
    });
    const before = snapshotFiles(stateDir);

    const result = runCli(stateDir);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(snapshotFiles(stateDir)).toEqual(before);
    const report = JSON.parse(result.stdout) as DryRunReport;
    expect(report.complete).toBe(true);
    expect(report.migrationReady).toBe(true);
    expect(report.sources.config).toMatchObject({ present: true, readable: true, rows: 1 });
    expect(report.totals).toMatchObject({
      runtimeRows: 2,
      sessionStoreTargets: 2,
      uniqueSessionStores: 1,
      sessionStoreScans: 1,
      transcriptDirectoriesScanned: 1,
    });
    expect(report.classifications).toMatchObject({ active: 2, conflict: 0, probe_error: 0 });
    expect(result.stdout).not.toContain(sharedDirectory);
    expect(result.stdout).not.toContain(main.key);
    expect(result.stdout).not.toContain(passthrough.key);
  });

  it("accepts multiple deleted archives and retains reset predecessors as lineage proof", () => {
    const stateDir = temporaryState();
    const current = {
      key: "agent:main:archived-current",
      sessionId: "archived-current-generation",
    };
    const predecessorId = "archived-predecessor-generation";
    createRuntimeDatabase(stateDir, []);
    createLegacyDatabase(stateDir, [{ ...current, title: "archived", deleted: true }]);
    for (const archiveStamp of ["2026-07-18T13-00-00.000Z", "2026-07-18T14-00-00.000Z"]) {
      writeTranscript(stateDir, current.sessionId, {
        kind: "deleted",
        archiveStamp,
        headerTimestamp: "2026-07-18T12:00:00.000Z",
        secret: "deleted",
      });
    }
    writeTranscript(stateDir, predecessorId, {
      kind: "reset",
      archiveStamp: "2026-07-18T12-00-00.000Z",
      headerTimestamp: "2026-07-17T11:00:00.000Z",
      secret: "predecessor",
    });
    const before = snapshotFiles(stateDir);

    const result = runCli(stateDir);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(snapshotFiles(stateDir)).toEqual(before);
    const report = JSON.parse(result.stdout) as DryRunReport;
    expect(report.complete).toBe(true);
    expect(report.migrationReady).toBe(true);
    expect(report.totals).toMatchObject({
      candidates: 1,
      transcriptVariants: { live: 0, deleted: 2, reset: 1, malformed: 0 },
    });
    expect(report.classifications).toMatchObject({ safe_trash: 1, conflict: 0, probe_error: 0 });
    expect(report.items).toEqual([
      expect.objectContaining({
        idHash: redacted(current.key),
        classification: "safe_trash",
        reasons: expect.arrayContaining([
          "legacy_delete_archived",
          "multiple_deleted_archives_recoverable",
          "reset_predecessor_proof",
        ]),
      }),
    ]);
  });

  it("recognises a safely restored legacy deletion as retryable Trash", () => {
    const stateDir = temporaryState();
    const restored = {
      key: "agent:main:restored-delete",
      sessionId: "restored-delete-generation",
    };
    createRuntimeDatabase(stateDir, []);
    createLegacyDatabase(stateDir, [{ ...restored, title: "restored", deleted: true }]);
    writeTranscript(stateDir, restored.sessionId, { secret: "restored" });

    const result = runCli(stateDir);

    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout) as DryRunReport;
    expect(report.migrationReady).toBe(true);
    expect(report.classifications).toMatchObject({ safe_trash: 1, conflict: 0, probe_error: 0 });
    expect(report.items).toEqual([
      expect.objectContaining({
        idHash: redacted(restored.key),
        classification: "safe_trash",
        reasons: expect.arrayContaining(["legacy_delete_restored"]),
      }),
    ]);
  });

  it("reports recoverable uncertainty as complete but not migration-ready", () => {
    const stateDir = temporaryState();
    const uncertain = {
      key: "agent:main:missing-transcript",
      sessionId: "missing-transcript-generation",
    };
    createRuntimeDatabase(stateDir, [uncertain]);
    createLegacyDatabase(stateDir, [{ ...uncertain, title: "uncertain" }]);
    const before = snapshotFiles(stateDir);

    const result = runCli(stateDir);

    expect(result.status).toBe(1);
    expect(result.stderr).toBe("");
    expect(snapshotFiles(stateDir)).toEqual(before);
    const report = JSON.parse(result.stdout) as DryRunReport;
    expect(report.complete).toBe(true);
    expect(report.migrationReady).toBe(false);
    expect(report.classifications).toMatchObject({
      recoverable_orphan: 1,
      conflict: 0,
      probe_error: 0,
    });
    expect(report.items).toEqual([
      expect.objectContaining({
        idHash: redacted(uncertain.key),
        classification: "recoverable_orphan",
        reasons: expect.arrayContaining(["runtime_without_live_transcript"]),
      }),
    ]);
  });

  it.each([
    {
      label: "an unmarked live sessions.json",
      live: Buffer.from('{"agent:main:live":{"sessionId":"private-live"}}'),
      backup: undefined,
      legacySource: "sessions_json",
      issue: "session_store_migration_pending",
    },
    {
      label: "a premigration backup without its marker",
      live: undefined,
      backup: Buffer.from('{"agent:main:backup":{"sessionId":"private-backup"}}'),
      legacySource: "premigration_backup",
      issue: "backup_without_marker",
    },
    {
      label: "unreconciled live and premigration files",
      live: Buffer.from('{"agent:main:live":{"sessionId":"private-live"}}'),
      backup: Buffer.from('{"agent:main:backup":{"sessionId":"private-backup"}}'),
      legacySource: "both",
      issue: "legacy_sources_conflict",
    },
  ])("blocks $label without changing either source or the database", (fixture) => {
    const stateDir = temporaryState();
    createRuntimeDatabase(stateDir, []);
    writeSessionStoreSource(stateDir, { live: fixture.live, backup: fixture.backup });
    const before = snapshotFiles(stateDir);

    const result = runCli(stateDir);

    expect(result.status).toBe(1);
    expect(result.stderr).toBe("");
    expect(snapshotFiles(stateDir)).toEqual(before);
    const report = JSON.parse(result.stdout) as DryRunReport;
    expect(report.complete).toBe(false);
    expect(report.migrationReady).toBe(false);
    expect(report.sessionStores).toMatchObject({
      complete: false,
      issues: [fixture.issue],
      targets: [
        expect.objectContaining({
          namespaceRows: 0,
          migrationMarker: "absent",
          legacySource: fixture.legacySource,
          issues: [fixture.issue],
        }),
      ],
    });
    expect(report.classifications.probe_error).toBe(1);
    expect(report.items?.[0]?.reasons).toContain(fixture.issue);
    expect(result.stdout).not.toContain("private-live");
    expect(result.stdout).not.toContain("private-backup");
    expect(result.stdout).not.toContain(stateDir);
  });

  it("blocks an unmarked live file when its namespace already has database rows", () => {
    const stateDir = temporaryState();
    createRuntimeDatabase(stateDir, [
      { key: "agent:main:db-live-conflict", sessionId: "private-db-generation" },
    ]);
    writeSessionStoreSource(stateDir, {
      live: Buffer.from('{"agent:main:file":{"sessionId":"private-file-generation"}}'),
    });
    const before = snapshotFiles(stateDir);

    const result = runCli(stateDir);

    expect(result.status).toBe(1);
    expect(snapshotFiles(stateDir)).toEqual(before);
    const report = JSON.parse(result.stdout) as DryRunReport;
    expect(report.migrationReady).toBe(false);
    expect(report.sessionStores).toMatchObject({
      complete: false,
      issues: ["unreconciled_session_store_sources"],
      targets: [
        expect.objectContaining({
          namespaceRows: 1,
          migrationMarker: "absent",
          legacySource: "sessions_json",
          issues: ["unreconciled_session_store_sources"],
        }),
      ],
    });
    expect(report.items?.[0]?.reasons).toContain("unreconciled_session_store_sources");
    expect(result.stdout).not.toContain("private-db-generation");
    expect(result.stdout).not.toContain("private-file-generation");
  });

  it.each([
    ["malformed JSON", "{"],
    ["a non-string value", JSON.stringify(123)],
  ])("blocks %s in a migration marker without modifying its source", (_label, markerValue) => {
    const stateDir = temporaryState();
    createRuntimeDatabase(stateDir, []);
    writeSessionStoreSource(stateDir, {
      live: Buffer.from('{"agent:main:marker":{"sessionId":"private-marker-source"}}'),
    });
    seedRawMigrationMarker(stateDir, "main", markerValue);
    const before = snapshotFiles(stateDir);

    const result = runCli(stateDir);

    expect(result.status).toBe(1);
    expect(snapshotFiles(stateDir)).toEqual(before);
    const report = JSON.parse(result.stdout) as DryRunReport;
    expect(report.complete).toBe(false);
    expect(report.migrationReady).toBe(false);
    expect(report.sessionStores).toMatchObject({
      complete: false,
      issues: ["invalid_migration_marker"],
      targets: [
        expect.objectContaining({
          migrationMarker: "invalid",
          legacySource: "sessions_json",
          issues: ["invalid_migration_marker"],
        }),
      ],
    });
    expect(report.items?.[0]?.reasons).toContain("invalid_migration_marker");
    expect(result.stdout).not.toContain("private-marker-source");
  });

  it("accepts a premigration backup when its canonical marker is intact", () => {
    const stateDir = temporaryState();
    createRuntimeDatabase(stateDir, []);
    writeSessionStoreSource(stateDir, {
      backup: Buffer.from('{"agent:main:backup":{"sessionId":"private-valid-backup"}}'),
    });
    seedRawMigrationMarker(stateDir, "main", JSON.stringify("2026-07-18T10:00:00.000Z"));
    const before = snapshotFiles(stateDir);

    const result = runCli(stateDir);

    expect(result.status).toBe(0);
    expect(snapshotFiles(stateDir)).toEqual(before);
    const report = JSON.parse(result.stdout) as DryRunReport;
    expect(report.complete).toBe(true);
    expect(report.migrationReady).toBe(true);
    expect(report.sessionStores).toMatchObject({
      complete: true,
      issues: [],
      targets: [
        expect.objectContaining({
          migrationMarker: "valid",
          legacySource: "premigration_backup",
          issues: [],
        }),
      ],
    });
  });

  it("blocks colliding custom store namespaces without modifying either source", () => {
    const stateDir = temporaryState();
    const storeTemplate = path.join(stateDir, "custom", "{agentId}.json");
    writeConfig(
      stateDir,
      JSON.stringify({
        session: { store: storeTemplate },
        agents: { list: [{ id: "main", default: true }, { id: "other" }] },
      }),
    );
    createRuntimeDatabase(stateDir, []);
    const mainPath = storeTemplate.replace("{agentId}", "main");
    const otherPath = storeTemplate.replace("{agentId}", "other");
    mkdirSync(path.dirname(mainPath), { recursive: true });
    writeFileSync(mainPath, '{"agent:main:one":{"sessionId":"private-main"}}');
    writeFileSync(otherPath, '{"agent:other:one":{"sessionId":"private-other"}}');
    seedRawMigrationMarker(
      stateDir,
      path.dirname(mainPath),
      JSON.stringify("2026-07-18T10:00:00.000Z"),
    );
    const before = snapshotFiles(stateDir);

    const result = runCli(stateDir);

    expect(result.status).toBe(1);
    expect(snapshotFiles(stateDir)).toEqual(before);
    const report = JSON.parse(result.stdout) as DryRunReport;
    expect(report.migrationReady).toBe(false);
    expect(report.sessionStores.complete).toBe(false);
    expect(report.sessionStores.issues).toContain("namespace_target_collision");
    expect(report.sessionStores.targets).toHaveLength(2);
    expect(
      report.sessionStores.targets.every((target) =>
        target.issues.includes("namespace_target_collision"),
      ),
    ).toBe(true);
    expect(result.stdout).not.toContain(stateDir);
    expect(result.stdout).not.toContain("private-main");
    expect(result.stdout).not.toContain("private-other");
  });

  it("blocks a database namespace that the configured store cannot represent", () => {
    const stateDir = temporaryState();
    const sharedStore = path.join(stateDir, "shared", "sessions.json");
    writeConfig(
      stateDir,
      JSON.stringify({
        session: { store: sharedStore },
        agents: { list: [{ id: "main", default: true }] },
      }),
    );
    createRuntimeDatabase(stateDir, [
      {
        key: "agent:main:unmapped-runtime",
        sessionId: "private-unmapped-generation",
        namespace: "retired",
      },
    ]);
    const before = snapshotFiles(stateDir);

    const result = runCli(stateDir);

    expect(result.status).toBe(1);
    expect(snapshotFiles(stateDir)).toEqual(before);
    const report = JSON.parse(result.stdout) as DryRunReport;
    expect(report.migrationReady).toBe(false);
    expect(report.sessionStores).toMatchObject({
      complete: false,
      issues: ["unmapped_db_namespace"],
    });
    expect(report.items?.[0]?.reasons).toContain("unmapped_db_namespace");
    expect(result.stdout).not.toContain(sharedStore);
    expect(result.stdout).not.toContain("private-unmapped-generation");
  });

  it("blocks a migration marker whose namespace the configured store cannot represent", () => {
    const stateDir = temporaryState();
    const sharedStore = path.join(stateDir, "shared", "sessions.json");
    writeConfig(stateDir, JSON.stringify({ session: { store: sharedStore } }));
    createRuntimeDatabase(stateDir, []);
    seedRawMigrationMarker(stateDir, "retired", JSON.stringify("2026-07-18T10:00:00.000Z"));
    const before = snapshotFiles(stateDir);

    const result = runCli(stateDir);

    expect(result.status).toBe(1);
    expect(snapshotFiles(stateDir)).toEqual(before);
    const report = JSON.parse(result.stdout) as DryRunReport;
    expect(report.migrationReady).toBe(false);
    expect(report.sessionStores).toMatchObject({
      complete: false,
      issues: ["unmapped_migration_marker"],
    });
    expect(report.items?.[0]?.reasons).toContain("unmapped_migration_marker");
    expect(result.stdout).not.toContain(sharedStore);
  });

  it("ignores the known auth single-store marker when it owns no session rows", () => {
    const stateDir = temporaryState();
    writeConfig(stateDir, JSON.stringify({}));
    createRuntimeDatabase(stateDir, []);
    seedRawMigrationMarker(
      stateDir,
      ".auth-single-store-migrated-v1",
      JSON.stringify("2026-07-18T10:00:00.000Z"),
    );
    const before = snapshotFiles(stateDir);

    const result = runCli(stateDir);

    expect(result.status).toBe(0);
    expect(snapshotFiles(stateDir)).toEqual(before);
    const report = JSON.parse(result.stdout) as DryRunReport;
    expect(report.migrationReady).toBe(true);
    expect(report.sessionStores).toMatchObject({ complete: true, issues: [] });
  });

  it("fails closed when config discovery cannot be trusted", () => {
    const stateDir = temporaryState();
    writeConfig(stateDir, "{ invalid JSON5");
    createRuntimeDatabase(stateDir, []);
    createLegacyDatabase(stateDir, [
      {
        key: "agent:main:config-probe",
        sessionId: "config-probe-generation",
        title: "private",
      },
    ]);
    const before = snapshotFiles(stateDir);

    const result = runCli(stateDir);

    expect(result.status).toBe(1);
    expect(result.stderr).toBe("");
    expect(snapshotFiles(stateDir)).toEqual(before);
    const report = JSON.parse(result.stdout) as DryRunReport;
    expect(report.complete).toBe(false);
    expect(report.migrationReady).toBe(false);
    expect(report.sources.config).toMatchObject({ present: true, readable: false });
    expect(report.classifications.probe_error).toBe(1);
    expect(report.items?.[0]?.reasons).toContain("config_read_failed");
    expect(result.stdout).not.toContain(stateDir);
  });

  it("reports an unreadable runtime authority as a probe error without exposing its path", () => {
    const stateDir = temporaryState();
    mkdirSync(path.join(stateDir, "sessions.db"));
    createLegacyDatabase(stateDir, [
      {
        key: "probe-session-private",
        sessionId: "probe-id-private",
        title: "PROBE PRIVATE TITLE",
      },
    ]);

    const result = runCli(stateDir);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("");
    const report = JSON.parse(result.stdout) as DryRunReport;
    expect(report.complete).toBe(false);
    expect(report.classifications.probe_error).toBe(1);
    expect(report.sources.sessionsDb).toMatchObject({ present: true, readable: false });
    expect(result.stdout).not.toContain(stateDir);
    expect(result.stdout).not.toContain("probe-session-private");
    expect(result.stdout).not.toContain("PROBE PRIVATE TITLE");
  });

  it("is valid JavaScript and can print help without opening a database", () => {
    expect(existsSync(cliPath)).toBe(true);
    const result = spawnSync(process.execPath, ["--no-warnings", cliPath, "--help"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("--state-dir");
    expect(result.stdout).toContain("--config");
    expect(result.stdout).toContain("--include-items");
  });
});
