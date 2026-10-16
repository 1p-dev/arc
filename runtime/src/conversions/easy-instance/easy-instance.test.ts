/**
 * The one-time Easy instance conversion, over synthetic trees shaped like a
 * real Easy 0.3.286 export: the gate, every step, idempotency, resume after a
 * crash at each step, the dry run, the junk allowlist's fence, the Fold path
 * rewrite and the per-boot old-home link. Hostile shapes too: symlinks out of
 * the roots, workspaces registered outside them, a real directory where the
 * old-home link goes.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrationMarkerKey } from "../../config/sessions/sessions-db.js";
import {
  type ConversionLogger,
  EASY_CONVERSION_MARKER_FILENAME,
  EasyConversionRefusal,
  resolveConversionRoots,
} from "./context.js";
import { detectEasyInstance } from "./detect.js";
import { runEasyInstanceConversion, runEasyInstanceConversionAtBoot } from "./index.js";
import { planJunk, protectedReason, sessionIndexImportMarkerKey } from "./junk.js";

type Tree = {
  root: string;
  home: string;
  configHome: string;
  stateDir: string;
  outside: string;
  env: NodeJS.ProcessEnv;
};

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "easy-conversion-"));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function quietLog(lines: string[] = []): ConversionLogger {
  return { info: (line) => lines.push(line), warn: (line) => lines.push(`warn: ${line}`) };
}

function write(file: string, text = "x", mode?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  if (mode !== undefined) {
    fs.chmodSync(file, mode);
  }
}

function emptyTree(name = "t"): Tree {
  const root = path.join(tmp, name);
  const home = path.join(root, "node");
  const configHome = path.join(home, ".1p");
  const stateDir = path.join(root, "data", "state");
  const outside = path.join(root, "outside");
  for (const dir of [configHome, stateDir, outside]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return { root, home, configHome, stateDir, outside, env: { HOME: home, PLAYER_ONE_STATE_DIR: stateDir } };
}

/**
 * A SQLite file with a non-empty WAL, as a tar of a live instance carries it:
 * the files are copied while the writer still holds the database open.
 */
function sqliteWithWal(target: string, build: (db: DatabaseSync) => void): void {
  const scratch = path.join(tmp, `scratch-${path.basename(target)}-${Math.random().toString(16).slice(2)}`);
  fs.mkdirSync(scratch, { recursive: true });
  const file = path.join(scratch, "db.sqlite");
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
  build(db);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(file, target);
  if (fs.existsSync(`${file}-wal`)) {
    fs.copyFileSync(`${file}-wal`, `${target}-wal`);
  }
  db.close();
}

/** main's copies of its session index, as the Easy 0.3.286 export carries them (state-relative). */
const SESSION_INDEX_COPIES = [
  "agents/main/sessions/sessions.json.premigration.bak",
  "agents/main/sessions/sessions.json.pre-fix-bak",
  "agents/main/sessions/sessions.json.pre-data-fix-bak",
  "agents/main/sessions/sessions.json.pre-sessionFile-fix-bak",
];

const OLD = (tree: Tree, rest: string) => path.join(tree.home, ".openclaw", rest);
const NEW = (tree: Tree, rest: string) => path.join(tree.configHome, rest);

const CONFIG_TEXT = (tree: Tree) =>
  `${JSON.stringify(
    {
      env: { vars: { OPENCLAW_GATEWAY_TOKEN: "placeholder-not-a-secret" } },
      gateway: { auth: { token: "${OPENCLAW_GATEWAY_TOKEN}" } },
      agents: {
        defaults: { workspace: OLD(tree, "workspaces/main") },
        list: [{ id: "bay", workspace: "~/.openclaw/workspaces/bay" }],
      },
    },
    null,
    2,
  )}\n`;

/** An Easy 0.3.286 export's shape, in small. */
function easyTree(name = "t"): Tree {
  const tree = emptyTree(name);
  const { stateDir: s, configHome: h } = tree;

  write(path.join(s, "openclaw.json"), CONFIG_TEXT(tree), 0o600);
  fs.symlinkSync(path.join(s, "openclaw.json"), path.join(h, "openclaw.json"));
  for (const ring of ["openclaw.json.bak", "openclaw.json.bak.1", "openclaw.json.good.2026-09-28"]) {
    write(path.join(s, ring), "{}");
  }
  write(path.join(h, "openclaw.json.broken.2026-05-29T17-26-10-819Z"), "{");

  sqliteWithWal(path.join(s, "easy.db"), (db) => {
    db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)");
    for (let i = 0; i < 50; i += 1) {
      db.prepare("INSERT INTO notes (body) VALUES (?)").run(`note ${i}`);
    }
  });
  sqliteWithWal(path.join(s, "jobs", "orchestration.db"), (db) => {
    db.exec(`
      CREATE TABLE memory_systems (slug TEXT PRIMARY KEY, workspace_path TEXT, system_root TEXT, fold_project TEXT);
      CREATE TABLE workspaces (id TEXT PRIMARY KEY, localPath TEXT, name TEXT);
      CREATE TABLE flow_runs (id TEXT PRIMARY KEY, flowPath TEXT);
    `);
    const ms = db.prepare("INSERT INTO memory_systems VALUES (?, ?, ?, ?)");
    ms.run("bay", OLD(tree, "workspaces/bay"), OLD(tree, "workspaces/bay/fold"), "bay-fold");
    ms.run("main", OLD(tree, "workspaces/main"), OLD(tree, "workspaces/main/memory"), "main-memory");
    ms.run("fresh", NEW(tree, "workspaces/fresh"), NEW(tree, "workspaces/fresh/fold"), "fresh");
    ms.run("foreign", "/data/workspaces/x", "/data/workspaces/x/fold", "x");
    const ws = db.prepare("INSERT INTO workspaces VALUES (?, ?, ?)");
    ws.run("w-main", OLD(tree, "workspaces/main"), "Main");
    ws.run("w-bay", OLD(tree, "workspaces/bay"), "Bay");
    ws.run("w-projects", OLD(tree, "workspaces/projects/p1"), "Project one");
    ws.run("w-out", path.join(tree.outside, "ws"), "Outside");
    db.prepare("INSERT INTO flow_runs VALUES (?, ?)").run("r1", OLD(tree, "workspaces/main/flows/a/FLOW.md"));
  });
  sqliteWithWal(path.join(s, "sessions.db"), (db) => {
    db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY)");
    db.prepare("INSERT INTO sessions VALUES (?)").run("s1");
    // main's session index was imported, as the session store records it; bay's never was.
    db.exec("CREATE TABLE sessions_meta (key TEXT PRIMARY KEY, value_json TEXT NOT NULL)");
    db.prepare("INSERT INTO sessions_meta VALUES (?, ?)").run(
      "migrated_from_json:main",
      JSON.stringify("2026-06-17T12:46:09.882Z"),
    );
  });
  write(path.join(s, "vault.db"), "vault-bytes");
  write(path.join(s, "gateway.db"), "");
  write(path.join(s, "orchestration.db"), "");
  fs.mkdirSync(path.join(h, "jobs"), { recursive: true });
  fs.symlinkSync(path.join(s, "jobs", "orchestration.db"), path.join(h, "jobs", "orchestration.db"));

  for (const ws of ["main", "bay", "projects/p1"]) {
    write(path.join(h, "workspaces", ws, ".openclaw", "workspace-state.json"), '{"setup":true}');
    write(path.join(h, "workspaces", ws, "notes.md"), `notes for ${ws}`);
  }
  write(path.join(h, "workspaces", "both", ".openclaw", "workspace-state.json"), "{}");
  write(path.join(h, "workspaces", "both", ".1p", "workspace-state.json"), "{}");
  write(path.join(h, "workspaces", "copied", "home", "node", ".openclaw", "workspaces", "x.md"), "user data");
  write(path.join(s, "workspace-claude", ".openclaw", "workspace-state.json"), "{}");
  write(path.join(tree.outside, "ws", ".openclaw", "workspace-state.json"), "{}");

  write(path.join(s, "migrations", "custom-skills-cache.json"), "{}");
  write(path.join(s, "agents", "main", "custom-skills-cache.json"), "{}");
  write(
    path.join(s, "agents", "main", "agent.json"),
    JSON.stringify({ agent: { workspace: OLD(tree, "workspaces/main") } }),
  );
  write(path.join(s, "agents", "main", "sessions", "abc.jsonl"), "{}\n");
  write(path.join(s, "agents", "main", "sessions", "abc.jsonl.deleted.2026-10-01T00-00-00Z"), "{}\n");
  fs.symlinkSync(
    OLD(tree, "agents/default/agent/auth-profiles.json"),
    path.join(s, "agents", "main", "auth-profiles.json"),
  );
  write(path.join(h, "agents", "default", "agent", "auth-profiles.json"), "{}", 0o600);

  // Junk the allowlist names.
  write(path.join(s, "jobs", "backups", "exports", "0cd264e4", "export-0cd264e4-part-001.zip.age"), "z".repeat(4096));
  write(path.join(s, "jobs", "backups", "exports", "0cd264e4", "manifest.json"), "{}");
  write(path.join(s, "manual-repair-backups", "easy-before-workspace-dedupe.db"), "d".repeat(1000));
  write(path.join(s, "easy.db.bak-20260728-dedup"), "b".repeat(500));
  write(path.join(s, "vault.db.bak.retire-673f5120"), "v".repeat(500));
  write(path.join(s, "jobs", "orchestration.db.bak-project-repair"), "o".repeat(500));
  write(path.join(h, "jobs", "orchestration.db.bak-split-123120"), "o".repeat(500));
  write(path.join(s, "backups", "full-purge", "orchestration-preimage.db"), "p".repeat(300));
  write(path.join(s, "config-backups", "openclaw.2026-06-01T17-06-35-487Z.bak.json"), "{}");
  write(path.join(h, "config-backups", "openclaw.2026-06-05T17-29-08-691Z.bak.json"), "{}");
  write(path.join(s, ".merge-backup-v1", "home-openclaw.json"), "{}");
  write(path.join(s, "openclaw-agents-backup.json"), "{}");
  write(path.join(h, "gws-config-acme.bak-20260728", "client_secret.json"), "{}", 0o644);
  write(path.join(s, "update-backups", "0.3.145", "17d583da64e910e1.md"), "u");
  write(path.join(s, "flowdown-builds", "flow_build_b1", "backups", "FLOW.md"), "f");
  write(path.join(s, "flowdown-builds", "flow_build_b1", "artifact.mjs.bak.1789"), "a");
  write(path.join(s, "flowdown-builds", "flow_build_b1", "plan.md.bak-20260801"), "a");
  write(path.join(s, "claude", "backups", ".claude.json.backup.1789260173956"), "c");
  write(path.join(h, "custom-skills", "ai-overviews", ".backups", "2026-08-01", "SKILL.md"), "s");
  for (const copy of SESSION_INDEX_COPIES) {
    write(path.join(s, copy), `{"copy":"${path.basename(copy)}"}`);
  }
  write(path.join(s, "agents", "bay", "profile.json.bak-20260612-012820"), '{"name":"Bay"}');
  write(path.join(s, "plugin-state.json.bak-20260612-012820"), '{"v":1}');
  write(path.join(s, "plugin-state.json.bak-20260625-132422"), '{"v":2}');
  write(path.join(s, "cron", "jobs.json.bak"), '{"version":1,"jobs":[]}');

  // What must stay.
  write(path.join(s, "agents", "main", "sessions", "sessions.json"), '{"live":"sessions"}');
  write(path.join(s, "agents", "bay", "profile.json"), '{"live":"profile"}');
  write(path.join(s, "plugin-state.json"), '{"live":"plugin-state"}');
  write(path.join(s, "cron", "jobs.json"), '{"live":"jobs"}');
  write(path.join(s, "vault-installation.json"), '{"version":1}', 0o600);
  write(path.join(h, "vault-keys", "keyring.json"), "{}", 0o600);
  for (const marker of [
    ".setup-done",
    ".state-merge-v2.done",
    ".historical-path-recovery-v2.done",
    ".orchestration-db-migrate-v2.done",
  ]) {
    write(path.join(s, marker), "done");
  }
  write(path.join(s, "flowdown-app-data", "38de78b5", "lead_backups._1_delete_lead.json"), "{}");
  write(path.join(s, "quarantined-attachments", "a.bin"), "q");
  write(path.join(s, "config-backups", "agent-files-before-config-home-paths-2026-10-15.json"), "{}");
  write(path.join(s, "flowdown-builds", "flow_build_b1", "artifact.mjs"), "live");
  write(path.join(h, "custom-skills", "ai-overviews", "SKILL.md"), "live");
  write(path.join(h, "gws-config-acme", "credentials.enc"), "enc", 0o600);

  // World-readable credentials.
  write(path.join(h, "google", "client_secret.json"), "{}", 0o644);
  write(path.join(s, "credentials", "whatsapp", "default", "session-1.json"), "{}", 0o644);
  write(path.join(h, "credentials", "user-prompt", "deploy_key.pub"), "ssh-ed25519", 0o644);
  write(path.join(tree.outside, "public.txt"), "public", 0o644);
  fs.symlinkSync(path.join(tree.outside, "public.txt"), path.join(h, "credentials", "linked-outside"));
  return tree;
}

/** Content hash with the tree's own root written as `<root>`, so two trees built alike compare equal. */
function sha(file: string, root: string): string {
  return createHash("sha256")
    .update(fs.readFileSync(file, "utf8").replaceAll(root, "<root>"))
    .digest("hex")
    .slice(0, 16);
}

/** Every path under the tree with its type, link target, mode and (non-database) content. */
function snapshot(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).toSorted((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        out.push(`${rel} -> ${path.relative(root, path.resolve(dir, fs.readlinkSync(full)))}`);
      } else if (stat.isDirectory()) {
        out.push(`${rel}/`);
        walk(full);
      } else if (/\.db(-wal|-shm)?$/u.test(entry.name)) {
        out.push(`${rel} db`);
      } else {
        out.push(`${rel} ${(stat.mode & 0o777).toString(8)} ${sha(full, root)}`);
      }
    }
  };
  walk(root);
  return out;
}

function rows(file: string, sql: string): unknown[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db
      .prepare(sql)
      .all()
      .map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

function lexists(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

describe("the gate", () => {
  it("finds nothing on a fresh volume", () => {
    const tree = emptyTree();
    const before = snapshot(tree.root);
    expect(detectEasyInstance(resolveConversionRoots(tree.env), tree.env)).toEqual({ state: "none", notes: [] });
    expect(runEasyInstanceConversion({ env: tree.env, log: quietLog() })).toEqual({ state: "none" });
    expect(snapshot(tree.root)).toEqual(before);
    expect(lexists(path.join(tree.home, ".openclaw"))).toBe(false);
  });

  it("names every signal on an Easy-shaped tree", () => {
    const tree = easyTree();
    expect(detectEasyInstance(resolveConversionRoots(tree.env), tree.env)).toEqual({
      state: "easy",
      signals: ["old-config", "old-database", "old-workspace-state"],
    });
  });

  it("converts on any one signal", () => {
    const configOnly = emptyTree("config");
    write(path.join(configOnly.stateDir, "easy.json"), "{}");
    expect(detectEasyInstance(resolveConversionRoots(configOnly.env), configOnly.env)).toMatchObject({
      state: "easy",
      signals: ["old-config"],
    });
    const dbOnly = emptyTree("db");
    write(path.join(dbOnly.stateDir, "1p.json"), "{}");
    write(path.join(dbOnly.stateDir, "easy.db"), "data");
    write(path.join(dbOnly.stateDir, "1p.db"), "");
    expect(detectEasyInstance(resolveConversionRoots(dbOnly.env), dbOnly.env)).toMatchObject({
      state: "easy",
      signals: ["old-database"],
    });
    const wsOnly = emptyTree("ws");
    write(path.join(wsOnly.configHome, "workspaces", "main", ".openclaw", "workspace-state.json"), "{}");
    expect(detectEasyInstance(resolveConversionRoots(wsOnly.env), wsOnly.env)).toMatchObject({
      state: "easy",
      signals: ["old-workspace-state"],
    });
  });

  it("leaves a Player One instance alone, whatever old names sit in it", () => {
    const tree = emptyTree();
    write(path.join(tree.stateDir, "1p.json"), "{}");
    write(path.join(tree.stateDir, "1p.db"), "data");
    write(path.join(tree.stateDir, "jobs", "backups", "exports", "e1", "part-001.zip"), "a Player One backup");
    fs.symlinkSync("1p.json", path.join(tree.stateDir, "openclaw.json"));
    write(path.join(tree.configHome, "workspaces", "main", ".openclaw", "workspace-state.json"), "{}");
    const before = snapshot(tree.root);
    expect(runEasyInstanceConversion({ env: tree.env, log: quietLog() })).toEqual({ state: "none" });
    expect(snapshot(tree.root)).toEqual(before);
  });

  it("reports a real old config beside 1p.json and changes nothing", () => {
    const tree = emptyTree();
    write(path.join(tree.stateDir, "1p.json"), "{}");
    write(path.join(tree.stateDir, "openclaw.json"), "{}");
    const lines: string[] = [];
    const before = snapshot(tree.root);
    expect(runEasyInstanceConversion({ env: tree.env, log: quietLog(lines) })).toEqual({ state: "none" });
    expect(lines).toEqual(["warn: openclaw.json sits beside 1p.json and is not read"]);
    expect(snapshot(tree.root)).toEqual(before);
  });

  it("never runs where the state dir is the config home (bare metal)", () => {
    const tree = easyTree();
    const env = { HOME: tree.home, PLAYER_ONE_STATE_DIR: tree.configHome };
    write(path.join(tree.configHome, "openclaw.json"), "{}");
    write(path.join(tree.configHome, "easy.db"), "data");
    const before = snapshot(tree.root);
    expect(runEasyInstanceConversion({ env, log: quietLog() })).toEqual({ state: "bare-metal" });
    expect(snapshot(tree.root)).toEqual(before);
  });

  it("reads the marker: complete, in progress, and unreadable (treated as complete)", () => {
    const tree = emptyTree();
    const roots = resolveConversionRoots(tree.env);
    const marker = path.join(tree.stateDir, EASY_CONVERSION_MARKER_FILENAME);
    write(marker, JSON.stringify({ conversion: "easy-instance", status: "complete", startedAt: "x" }));
    expect(detectEasyInstance(roots, tree.env)).toMatchObject({ state: "converted" });
    write(marker, JSON.stringify({ conversion: "easy-instance", status: "in-progress", startedAt: "x" }));
    expect(detectEasyInstance(roots, tree.env)).toMatchObject({ state: "resume" });
    write(marker, "{not json");
    expect(detectEasyInstance(roots, tree.env)).toEqual({ state: "converted", marker: null });
  });
});

describe("a full conversion", () => {
  it("lands every file where Player One looks and leaves the data alone", () => {
    const tree = easyTree();
    const { stateDir: s, configHome: h } = tree;
    const configBytes = fs.readFileSync(path.join(s, "openclaw.json"));
    const lines: string[] = [];
    const outcome = runEasyInstanceConversion({ env: tree.env, log: quietLog(lines), now: () => new Date(0) });
    expect(outcome).toMatchObject({ state: "completed", resumed: false });

    // Config: renamed byte for byte, old names gone, placeholder reported.
    expect(fs.readFileSync(path.join(s, "1p.json"))).toEqual(configBytes);
    expect(lexists(path.join(s, "openclaw.json"))).toBe(false);
    expect(lexists(path.join(h, "openclaw.json"))).toBe(false);
    expect(lines.some((line) => line.startsWith("warn: config: references ${OPENCLAW_GATEWAY_TOKEN}"))).toBe(true);
    expect(lines.join("\n")).not.toContain("placeholder-not-a-secret");

    // Main database: renamed with the rows that were only in its WAL, nothing left under the old name.
    expect(rows(path.join(s, "1p.db"), "SELECT count(*) AS n FROM notes")).toEqual([{ n: 50 }]);
    for (const old of ["easy.db", "easy.db-wal", "easy.db-shm"]) {
      expect(lexists(path.join(s, old))).toBe(false);
    }
    expect(lexists(path.join(s, "1p.db-wal")) ? fs.statSync(path.join(s, "1p.db-wal")).size : 0).toBe(0);
    expect(rows(path.join(s, "sessions.db"), "SELECT count(*) AS n FROM sessions")).toEqual([{ n: 1 }]);

    // Stray databases and the home tree's route to the store.
    expect(lexists(path.join(s, "gateway.db"))).toBe(false);
    expect(lexists(path.join(s, "orchestration.db"))).toBe(false);
    expect(lexists(path.join(h, "jobs", "orchestration.db"))).toBe(false);
    expect(fs.lstatSync(path.join(s, "jobs", "orchestration.db")).isFile()).toBe(true);

    // Fold paths: only the three columns, only old-home values.
    const orch = path.join(s, "jobs", "orchestration.db");
    expect(rows(orch, "SELECT slug, workspace_path, system_root FROM memory_systems ORDER BY slug")).toEqual([
      { slug: "bay", workspace_path: NEW(tree, "workspaces/bay"), system_root: NEW(tree, "workspaces/bay/fold") },
      { slug: "foreign", workspace_path: "/data/workspaces/x", system_root: "/data/workspaces/x/fold" },
      { slug: "fresh", workspace_path: NEW(tree, "workspaces/fresh"), system_root: NEW(tree, "workspaces/fresh/fold") },
      { slug: "main", workspace_path: NEW(tree, "workspaces/main"), system_root: NEW(tree, "workspaces/main/memory") },
    ]);
    expect(rows(orch, "SELECT id, localPath FROM workspaces ORDER BY id")).toEqual([
      { id: "w-bay", localPath: NEW(tree, "workspaces/bay") },
      { id: "w-main", localPath: NEW(tree, "workspaces/main") },
      { id: "w-out", localPath: path.join(tree.outside, "ws") },
      { id: "w-projects", localPath: NEW(tree, "workspaces/projects/p1") },
    ]);
    expect(rows(orch, "SELECT flowPath FROM flow_runs")).toEqual([
      { flowPath: OLD(tree, "workspaces/main/flows/a/FLOW.md") },
    ]);
    expect(outcome).toMatchObject({ report: { foldPaths: { memorySystems: 2, workspaces: 3 } } });

    // Workspaces: renamed with a link; a conflict and user data left; nothing outside the roots touched.
    for (const ws of ["workspaces/main", "workspaces/bay", "workspaces/projects/p1"]) {
      expect(fs.readFileSync(path.join(h, ws, ".1p", "workspace-state.json"), "utf8")).toBe('{"setup":true}');
      expect(fs.readlinkSync(path.join(h, ws, ".openclaw"))).toBe(".1p");
    }
    expect(fs.readlinkSync(path.join(s, "workspace-claude", ".openclaw"))).toBe(".1p");
    expect(fs.lstatSync(path.join(h, "workspaces", "both", ".openclaw")).isDirectory()).toBe(true);
    expect(fs.lstatSync(path.join(h, "workspaces", "both", ".1p")).isDirectory()).toBe(true);
    expect(fs.lstatSync(path.join(h, "workspaces", "copied", "home", "node", ".openclaw")).isDirectory()).toBe(true);
    expect(fs.lstatSync(path.join(tree.outside, "ws", ".openclaw")).isDirectory()).toBe(true);
    expect(outcome).toMatchObject({ report: { workspaces: { conflicts: ["home/workspaces/both"] } } });

    // Caches.
    expect(lexists(path.join(s, "migrations", "custom-skills-cache.json"))).toBe(false);
    expect(lexists(path.join(s, "agents", "main", "custom-skills-cache.json"))).toBe(false);

    // Junk gone, everything else kept.
    for (const gone of [
      path.join(s, "jobs", "backups", "exports", "0cd264e4"),
      path.join(s, "manual-repair-backups"),
      path.join(s, "easy.db.bak-20260728-dedup"),
      path.join(s, "vault.db.bak.retire-673f5120"),
      path.join(s, "jobs", "orchestration.db.bak-project-repair"),
      path.join(h, "jobs", "orchestration.db.bak-split-123120"),
      path.join(s, "backups"),
      path.join(s, "openclaw.json.bak"),
      path.join(s, "openclaw.json.bak.1"),
      path.join(s, "openclaw.json.good.2026-09-28"),
      path.join(h, "openclaw.json.broken.2026-05-29T17-26-10-819Z"),
      path.join(s, "config-backups", "openclaw.2026-06-01T17-06-35-487Z.bak.json"),
      path.join(h, "config-backups", "openclaw.2026-06-05T17-29-08-691Z.bak.json"),
      path.join(s, ".merge-backup-v1"),
      path.join(s, "openclaw-agents-backup.json"),
      path.join(h, "gws-config-acme.bak-20260728"),
      path.join(s, "update-backups"),
      path.join(s, "claude", "backups"),
      path.join(h, "custom-skills", "ai-overviews", ".backups"),
      ...SESSION_INDEX_COPIES.map((copy) => path.join(s, copy)),
      path.join(s, "agents", "bay", "profile.json.bak-20260612-012820"),
      path.join(s, "plugin-state.json.bak-20260612-012820"),
      path.join(s, "plugin-state.json.bak-20260625-132422"),
      path.join(s, "cron", "jobs.json.bak"),
    ]) {
      expect(lexists(gone), gone).toBe(false);
    }
    for (const kept of [
      path.join(s, "jobs", "backups", "exports"),
      path.join(s, "vault.db"),
      path.join(s, "vault-installation.json"),
      path.join(h, "vault-keys", "keyring.json"),
      path.join(s, ".setup-done"),
      path.join(s, ".state-merge-v2.done"),
      path.join(s, ".historical-path-recovery-v2.done"),
      path.join(s, ".orchestration-db-migrate-v2.done"),
      path.join(s, "agents", "main", "sessions", "abc.jsonl"),
      path.join(s, "agents", "main", "sessions", "abc.jsonl.deleted.2026-10-01T00-00-00Z"),
      path.join(s, "flowdown-app-data", "38de78b5", "lead_backups._1_delete_lead.json"),
      path.join(s, "quarantined-attachments", "a.bin"),
      path.join(s, "agents", "main", "sessions", "sessions.json"),
      path.join(s, "agents", "bay", "profile.json"),
      path.join(s, "plugin-state.json"),
      path.join(s, "cron", "jobs.json"),
      path.join(s, "config-backups", "agent-files-before-config-home-paths-2026-10-15.json"),
      path.join(s, "flowdown-builds", "flow_build_b1", "artifact.mjs"),
      // A sealed build's integrity hash covers every file in it, backups included.
      path.join(s, "flowdown-builds", "flow_build_b1", "backups", "FLOW.md"),
      path.join(s, "flowdown-builds", "flow_build_b1", "artifact.mjs.bak.1789"),
      path.join(s, "flowdown-builds", "flow_build_b1", "plan.md.bak-20260801"),
      path.join(h, "custom-skills", "ai-overviews", "SKILL.md"),
      path.join(h, "gws-config-acme", "credentials.enc"),
      path.join(h, "workspaces", "main", "notes.md"),
    ]) {
      expect(lexists(kept), kept).toBe(true);
    }
    expect(outcome).toMatchObject({ report: { junk: { failed: [] } } });

    // Credentials 0600, a link out of the roots not followed.
    for (const file of [
      path.join(h, "google", "client_secret.json"),
      path.join(s, "credentials", "whatsapp", "default", "session-1.json"),
      path.join(h, "credentials", "user-prompt", "deploy_key.pub"),
    ]) {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
    expect(fs.statSync(path.join(tree.outside, "public.txt")).mode & 0o777).toBe(0o644);
    expect(outcome).toMatchObject({ report: { permissionsTightened: 3 } });

    // The old home resolves to the new one, so stored old paths still open.
    expect(fs.readlinkSync(path.join(tree.home, ".openclaw"))).toBe(".1p");
    expect(fs.readFileSync(path.join(s, "agents", "main", "auth-profiles.json"), "utf8")).toBe("{}");
    expect(fs.existsSync(OLD(tree, "workspaces/main/notes.md"))).toBe(true);

    // The marker, complete, with the report and no secrets.
    const marker = JSON.parse(fs.readFileSync(path.join(s, EASY_CONVERSION_MARKER_FILENAME), "utf8"));
    expect(marker).toMatchObject({
      version: 1,
      conversion: "easy-instance",
      status: "complete",
      startedAt: new Date(0).toISOString(),
      completedAt: new Date(0).toISOString(),
      signals: ["old-config", "old-database", "old-workspace-state"],
      report: { config: { renamedFrom: "openclaw.json", placeholders: ["OPENCLAW_GATEWAY_TOKEN"] } },
    });
    expect(fs.statSync(path.join(s, EASY_CONVERSION_MARKER_FILENAME)).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(marker)).not.toContain("placeholder-not-a-secret");
  });

  it("never leaves an empty 1p.db: an empty one in the way goes, the data takes its place", () => {
    const tree = easyTree();
    write(path.join(tree.stateDir, "1p.db"), "");
    runEasyInstanceConversion({ env: tree.env, log: quietLog() });
    expect(rows(path.join(tree.stateDir, "1p.db"), "SELECT count(*) AS n FROM notes")).toEqual([{ n: 50 }]);
  });

  it("is idempotent: a second boot changes nothing but keeps the link", () => {
    const tree = easyTree();
    runEasyInstanceConversion({ env: tree.env, log: quietLog() });
    const after = snapshot(tree.root);
    expect(runEasyInstanceConversion({ env: tree.env, log: quietLog() })).toEqual({
      state: "converted",
      oldConfigHomeLink: "present",
    });
    expect(snapshot(tree.root)).toEqual(after);
  });

  it("never deletes on a converted instance: Player One's own backups later live where Easy's junk was", () => {
    const tree = easyTree();
    runEasyInstanceConversion({ env: tree.env, log: quietLog() });
    write(path.join(tree.stateDir, "jobs", "backups", "exports", "new", "part-001.zip"), "new backup");
    write(path.join(tree.stateDir, "backups", "x"), "x");
    runEasyInstanceConversion({ env: tree.env, log: quietLog() });
    expect(fs.existsSync(path.join(tree.stateDir, "jobs", "backups", "exports", "new", "part-001.zip"))).toBe(true);
    expect(fs.existsSync(path.join(tree.stateDir, "backups", "x"))).toBe(true);
  });
});

describe("resume after a crash", () => {
  const CRASH_POINTS = [
    "databases: checkpointed",
    "databases: renamed",
    "databases: removed",
    "fold paths: rewrote",
    "workspaces: renamed",
    "caches: removed",
    "junk: removed",
    "config: removed",
    "permissions: set",
    "old home: linked",
    "config: renamed",
  ];

  for (const crashAt of CRASH_POINTS) {
    it(`ends where an uninterrupted run ends, crashing after "${crashAt}"`, () => {
      const reference = easyTree("reference");
      runEasyInstanceConversion({ env: reference.env, log: quietLog(), now: () => new Date(0) });

      const tree = easyTree("crashed");
      const crashing: ConversionLogger = {
        info: (line) => {
          if (line.startsWith(crashAt)) {
            throw new Error(`simulated crash after ${crashAt}`);
          }
        },
        warn: () => {},
      };
      expect(() => runEasyInstanceConversion({ env: tree.env, log: crashing, now: () => new Date(0) })).toThrow(
        "simulated crash",
      );
      const marker = JSON.parse(fs.readFileSync(path.join(tree.stateDir, EASY_CONVERSION_MARKER_FILENAME), "utf8"));
      expect(marker.status).toBe("in-progress");

      const outcome = runEasyInstanceConversion({ env: tree.env, log: quietLog(), now: () => new Date(0) });
      expect(outcome).toMatchObject({ state: "completed", resumed: true });

      const strip = (lines: string[]) =>
        lines.filter((line) => !line.startsWith(`data/state/${EASY_CONVERSION_MARKER_FILENAME}`));
      expect(strip(snapshot(tree.root))).toEqual(strip(snapshot(reference.root)));
      for (const sql of [
        "SELECT slug, workspace_path, system_root FROM memory_systems ORDER BY slug",
        "SELECT id, localPath FROM workspaces ORDER BY id",
      ]) {
        const normalize = (value: unknown) => JSON.stringify(value).replaceAll(reference.root, "<root>");
        expect(
          normalize(rows(path.join(tree.stateDir, "jobs", "orchestration.db"), sql)).replaceAll(tree.root, "<root>"),
        ).toBe(normalize(rows(path.join(reference.stateDir, "jobs", "orchestration.db"), sql)));
      }
      expect(rows(path.join(tree.stateDir, "1p.db"), "SELECT count(*) AS n FROM notes")).toEqual([{ n: 50 }]);
    });
  }

  it("finishes a config rename stopped between the link and the unlink", () => {
    const tree = easyTree();
    write(
      path.join(tree.stateDir, EASY_CONVERSION_MARKER_FILENAME),
      JSON.stringify({ conversion: "easy-instance", status: "in-progress", startedAt: "x", signals: ["old-config"] }),
    );
    fs.linkSync(path.join(tree.stateDir, "openclaw.json"), path.join(tree.stateDir, "1p.json"));
    runEasyInstanceConversion({ env: tree.env, log: quietLog() });
    expect(lexists(path.join(tree.stateDir, "openclaw.json"))).toBe(false);
    expect(fs.readFileSync(path.join(tree.stateDir, "1p.json"), "utf8")).toBe(CONFIG_TEXT(tree));
  });

  it("finishes a workspace rename stopped before its link", () => {
    const tree = easyTree();
    write(
      path.join(tree.stateDir, EASY_CONVERSION_MARKER_FILENAME),
      JSON.stringify({ conversion: "easy-instance", status: "in-progress", startedAt: "x", signals: ["old-config"] }),
    );
    const main = path.join(tree.configHome, "workspaces", "main");
    fs.renameSync(path.join(main, ".openclaw"), path.join(main, ".1p"));
    runEasyInstanceConversion({ env: tree.env, log: quietLog() });
    expect(fs.readlinkSync(path.join(main, ".openclaw"))).toBe(".1p");
    expect(fs.readFileSync(path.join(main, ".1p", "workspace-state.json"), "utf8")).toBe('{"setup":true}');
  });
});

describe("the dry run", () => {
  it("prints the plan and changes nothing, not even the marker", () => {
    const tree = easyTree();
    const before = snapshot(tree.root);
    const lines: string[] = [];
    const outcome = runEasyInstanceConversion({ env: tree.env, dryRun: true, log: quietLog(lines) });
    expect(outcome).toMatchObject({
      state: "planned",
      report: {
        config: { renamedFrom: "openclaw.json" },
        databases: { adopted: true },
        foldPaths: { memorySystems: 2, workspaces: 3 },
        permissionsTightened: 4,
        oldConfigHomeLink: "would-create",
      },
    });
    expect(lines).toContain("databases: would rename easy.db to 1p.db, with its sidecars");
    expect(lines.some((line) => line.startsWith("junk: would remove state/manual-repair-backups/"))).toBe(true);
    expect(snapshot(tree.root)).toEqual(before);
  });

  it("stops the boot when it found work, and lets it continue when it found none", async () => {
    const tree = easyTree();
    const before = snapshot(tree.root);
    const env = { ...tree.env, PLAYER_ONE_EASY_CONVERSION_DRY_RUN: "1" };
    await expect(runEasyInstanceConversionAtBoot({ env, log: quietLog() })).rejects.toThrow(EasyConversionRefusal);
    expect(snapshot(tree.root)).toEqual(before);

    const fresh = emptyTree("fresh");
    await expect(
      runEasyInstanceConversionAtBoot({
        env: { ...fresh.env, PLAYER_ONE_EASY_CONVERSION_DRY_RUN: "1" },
        log: quietLog(),
      }),
    ).resolves.toEqual({ state: "none" });
  });
});

describe("refusals leave the restored tree exactly as it was", () => {
  const cases: Array<[string, (tree: Tree) => void, RegExp]> = [
    [
      "two real old configs",
      (tree) => write(path.join(tree.stateDir, "easy.json"), "{}"),
      /easy\.json and openclaw\.json are both real files/u,
    ],
    [
      "a 1p.db with data beside easy.db",
      (tree) => write(path.join(tree.stateDir, "1p.db"), "data"),
      /1p\.db and easy\.db both hold data/u,
    ],
    [
      "a 1p.db-wal with no 1p.db",
      (tree) => write(path.join(tree.stateDir, "1p.db-wal"), "frames"),
      /would pair with the wrong database/u,
    ],
    [
      "PLAYER_ONE_CONFIG_PATH elsewhere",
      (tree) => {
        tree.env.PLAYER_ONE_CONFIG_PATH = path.join(tree.outside, "1p.json");
      },
      /PLAYER_ONE_CONFIG_PATH names/u,
    ],
  ];
  for (const [label, arrange, message] of cases) {
    it(label, () => {
      const tree = easyTree();
      arrange(tree);
      const before = snapshot(tree.root);
      expect(() => runEasyInstanceConversion({ env: tree.env, log: quietLog() })).toThrow(message);
      expect(snapshot(tree.root)).toEqual(before);
    });
  }

  it("rolls the Fold path rewrite back as one transaction", () => {
    const tree = easyTree();
    const orch = path.join(tree.stateDir, "jobs", "orchestration.db");
    const db = new DatabaseSync(orch);
    db.exec(
      "CREATE TRIGGER boom BEFORE UPDATE ON workspaces WHEN NEW.id = 'w-projects' BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    db.close();
    expect(() => runEasyInstanceConversion({ env: tree.env, log: quietLog() })).toThrow(/rolled back/u);
    expect(rows(orch, "SELECT system_root FROM memory_systems WHERE slug = 'bay'")).toEqual([
      { system_root: OLD(tree, "workspaces/bay/fold") },
    ]);
    expect(rows(orch, "SELECT localPath FROM workspaces WHERE id = 'w-main'")).toEqual([
      { localPath: OLD(tree, "workspaces/main") },
    ]);
  });

  it("skips a store whose schema predates the Fold columns", () => {
    const tree = emptyTree();
    write(path.join(tree.stateDir, "openclaw.json"), "{}");
    sqliteWithWal(path.join(tree.stateDir, "jobs", "orchestration.db"), (db) => {
      db.exec("CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT)");
    });
    expect(runEasyInstanceConversion({ env: tree.env, log: quietLog() })).toMatchObject({
      state: "completed",
      report: { foldPaths: { memorySystems: 0, workspaces: 0 } },
    });
  });
});

describe("the old-home link at every boot of a converted instance", () => {
  it("is re-made after a restart wipes the overlay", () => {
    const tree = easyTree();
    runEasyInstanceConversion({ env: tree.env, log: quietLog() });
    fs.rmSync(path.join(tree.home, ".openclaw"));
    expect(runEasyInstanceConversion({ env: tree.env, log: quietLog() })).toEqual({
      state: "converted",
      oldConfigHomeLink: "created",
    });
    expect(fs.readlinkSync(path.join(tree.home, ".openclaw"))).toBe(".1p");
  });

  it("repoints a link that names somewhere else", () => {
    const tree = easyTree();
    runEasyInstanceConversion({ env: tree.env, log: quietLog() });
    fs.rmSync(path.join(tree.home, ".openclaw"));
    fs.symlinkSync(tree.outside, path.join(tree.home, ".openclaw"));
    expect(runEasyInstanceConversion({ env: tree.env, log: quietLog() })).toMatchObject({
      oldConfigHomeLink: "repointed",
    });
    expect(fs.readlinkSync(path.join(tree.home, ".openclaw"))).toBe(".1p");
  });

  it("never replaces a real directory there, and says so", () => {
    const tree = easyTree();
    write(path.join(tree.home, ".openclaw", "keep.txt"), "a real directory");
    const lines: string[] = [];
    const outcome = runEasyInstanceConversion({ env: tree.env, log: quietLog(lines) });
    expect(outcome).toMatchObject({ state: "completed", report: { oldConfigHomeLink: "blocked" } });
    expect(fs.readFileSync(path.join(tree.home, ".openclaw", "keep.txt"), "utf8")).toBe("a real directory");
    expect(lines.some((line) => line.startsWith("warn: old home:") && line.includes("is a real directory"))).toBe(true);
  });
});

describe("the junk allowlist's fence", () => {
  it("refuses live databases, sidecars, transcript archives and anything holding a kept path", () => {
    const tree = easyTree();
    const roots = resolveConversionRoots(tree.env);
    const s = tree.stateDir;
    expect(protectedReason(roots, path.join(s, "easy.db"))).toMatch(/holds/u);
    expect(protectedReason(roots, path.join(s, "jobs", "orchestration.db-wal"))).toBe("a SQLite sidecar");
    expect(protectedReason(roots, path.join(s, "x.jsonl.reset.2026"))).toBe("a transcript archive");
    expect(protectedReason(roots, s)).toMatch(/holds/u);
    expect(protectedReason(roots, path.join(s, "jobs"))).toMatch(/holds state\/jobs\/orchestration\.db/u);
    expect(protectedReason(roots, path.join(tree.configHome, "vault-keys"))).toMatch(/holds home\/vault-keys/u);
    expect(protectedReason(roots, path.join(s, "flowdown-builds", "flow_build_b1", "backups"))).toBe(
      "inside state/flowdown-builds",
    );
    expect(protectedReason(roots, path.join(s, "agents", "main", "sessions", "old.jsonl.bak"))).toBe(
      "inside state/agents",
    );
    expect(protectedReason(roots, path.join(s, "manual-repair-backups"))).toBeNull();
  });

  it("never follows or removes a symlink a pattern would match", () => {
    const tree = easyTree();
    const s = tree.stateDir;
    write(path.join(tree.outside, "precious", "data.txt"), "keep");
    fs.rmSync(path.join(s, "backups"), { recursive: true });
    fs.symlinkSync(path.join(tree.outside, "precious"), path.join(s, "backups"));
    fs.symlinkSync(path.join(s, "jobs", "orchestration.db"), path.join(s, "jobs", "backups", "exports", "live-link"));
    fs.mkdirSync(path.join(s, "flowdown-builds"), { recursive: true });
    fs.symlinkSync(tree.outside, path.join(s, "flowdown-builds", "escape"));
    write(path.join(tree.outside, "backups", "x.txt"), "keep");
    const roots = resolveConversionRoots(tree.env);
    const planned = planJunk(roots).candidates.map((candidate) => candidate.path);
    expect(planned).not.toContain(path.join(s, "backups"));
    expect(planned).not.toContain(path.join(s, "jobs", "backups", "exports", "live-link"));
    expect(planned.some((candidate) => candidate.startsWith(tree.outside))).toBe(false);

    runEasyInstanceConversion({ env: tree.env, log: quietLog() });
    expect(fs.readFileSync(path.join(tree.outside, "precious", "data.txt"), "utf8")).toBe("keep");
    expect(fs.readFileSync(path.join(tree.outside, "backups", "x.txt"), "utf8")).toBe("keep");
    expect(fs.lstatSync(path.join(s, "jobs", "backups", "exports", "live-link")).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(path.join(s, "jobs", "orchestration.db")).isFile()).toBe(true);
  });
});

describe("the small copies beside live state files (operator decision, 2026-10-17)", () => {
  it.each([
    { pattern: "session-index-copies", copies: SESSION_INDEX_COPIES, live: "agents/main/sessions/sessions.json" },
    {
      pattern: "agent-profile-copies",
      copies: ["agents/bay/profile.json.bak-20260612-012820"],
      live: "agents/bay/profile.json",
    },
    {
      pattern: "plugin-state-copies",
      copies: ["plugin-state.json.bak-20260612-012820", "plugin-state.json.bak-20260625-132422"],
      live: "plugin-state.json",
    },
    { pattern: "cron-store-copy", copies: ["cron/jobs.json.bak"], live: "cron/jobs.json" },
  ])("$pattern: every copy goes, the live $live stays byte for byte and fenced", ({ pattern, copies, live }) => {
    const tree = easyTree();
    const s = tree.stateDir;
    const roots = resolveConversionRoots(tree.env);
    const liveBytes = fs.readFileSync(path.join(s, live));
    const copyBytes = copies.reduce((total, copy) => total + fs.statSync(path.join(s, copy)).size, 0);
    expect(protectedReason(roots, path.join(s, live))).not.toBeNull();

    const outcome = runEasyInstanceConversion({ env: tree.env, log: quietLog() });
    for (const copy of copies) {
      expect(lexists(path.join(s, copy)), copy).toBe(false);
    }
    expect(fs.readFileSync(path.join(s, live))).toEqual(liveBytes);
    expect(outcome).toMatchObject({ report: { junk: { byPattern: { [pattern]: copyBytes }, failed: [] } } });
  });

  it("keeps a .premigration.bak the session store would still import: no marker, or one it would not accept", () => {
    const tree = easyTree();
    const s = tree.stateDir;
    const db = new DatabaseSync(path.join(s, "sessions.db"));
    db.prepare("INSERT INTO sessions_meta VALUES (?, ?)").run("migrated_from_json:serv", JSON.stringify("yesterday"));
    db.prepare("INSERT INTO sessions_meta VALUES (?, ?)").run("migrated_from_json:mika", "{not json");
    db.prepare("INSERT INTO sessions_meta VALUES (?, ?)").run("migrated_from_json:cloud", JSON.stringify(1789));
    db.close();
    for (const agent of ["bay", "serv", "mika", "cloud"]) {
      write(path.join(s, "agents", agent, "sessions", "sessions.json.premigration.bak"), `{"only":"${agent}"}`);
    }
    write(path.join(s, "agents", "bay", "sessions", "sessions.json.pre-fix-bak"), "{}");
    const lines: string[] = [];

    runEasyInstanceConversion({ env: tree.env, log: quietLog(lines) });
    for (const agent of ["bay", "serv", "mika", "cloud"]) {
      const copy = path.join(s, "agents", agent, "sessions", "sessions.json.premigration.bak");
      expect(fs.readFileSync(copy, "utf8"), agent).toBe(`{"only":"${agent}"}`);
      expect(
        lines.some((line) =>
          line.startsWith(
            `warn: junk: matched but kept, state/agents/${agent}/sessions/sessions.json.premigration.bak`,
          ),
        ),
        agent,
      ).toBe(true);
    }
    // Only the store's own copy is held back: a copy taken by hand is no import source.
    expect(lexists(path.join(s, "agents", "bay", "sessions", "sessions.json.pre-fix-bak"))).toBe(false);
    expect(lexists(path.join(s, "agents", "main", "sessions", "sessions.json.premigration.bak"))).toBe(false);
  });

  it("keeps every .premigration.bak when sessions.db is missing, not a database, a link, or predates its meta table", () => {
    const premigration = (tree: Tree) => path.join(tree.stateDir, SESSION_INDEX_COPIES[0]);
    const sessionsDb = (tree: Tree, suffix = "") => path.join(tree.stateDir, `sessions.db${suffix}`);
    const missing = easyTree("missing");
    for (const suffix of ["", "-wal"]) {
      fs.rmSync(sessionsDb(missing, suffix), { force: true });
    }
    const garbage = easyTree("garbage");
    fs.rmSync(sessionsDb(garbage, "-wal"), { force: true });
    fs.writeFileSync(sessionsDb(garbage), "not a database");
    // A marked store elsewhere, linked in: the fence reads only the state dir's own file.
    const linked = easyTree("linked");
    for (const suffix of ["", "-wal"]) {
      if (lexists(sessionsDb(linked, suffix))) {
        fs.renameSync(sessionsDb(linked, suffix), path.join(linked.outside, `sessions.db${suffix}`));
      }
    }
    fs.symlinkSync(path.join(linked.outside, "sessions.db"), sessionsDb(linked));
    const older = easyTree("older");
    const db = new DatabaseSync(sessionsDb(older));
    db.exec("DROP TABLE sessions_meta");
    db.close();
    for (const tree of [missing, garbage, linked, older]) {
      const { candidates, refused } = planJunk(resolveConversionRoots(tree.env));
      const planned = candidates.map((candidate) => candidate.path);
      expect(planned).not.toContain(premigration(tree));
      expect(planned).toContain(path.join(tree.stateDir, SESSION_INDEX_COPIES[1]));
      expect(refused.some((line) => line.startsWith(`state/${SESSION_INDEX_COPIES[0]} (`))).toBe(true);
    }
  });

  it("opens the agents' tree for those two shapes only, as regular files under real directories", () => {
    const tree = easyTree();
    const s = tree.stateDir;
    const roots = resolveConversionRoots(tree.env);
    const agents = (rest: string) => path.join(s, "agents", rest);
    // Lookalikes at the wrong depth, under the wrong name, or in another protected tree.
    for (const lookalike of [
      agents("main/sessions/sessions.json"),
      agents("main/sessions/sessions.json.lock"),
      agents("main/sessions/sessions.json.bak.1"),
      agents("main/sessions/abc.jsonl.pre-fix-bak"),
      agents("main/sessions/nested/sessions.json.pre-fix-bak"),
      agents("main/agent/sessions.json.pre-fix-bak"),
      agents("main/sessions.json.pre-fix-bak"),
      agents("bay/profile.json"),
      agents("bay/agent/profile.json.bak-20260612"),
      agents("profile.json.bak-20260612"),
      path.join(s, "flowdown-builds", "flow_build_b1", "sessions", "sessions.json.pre-fix-bak"),
      path.join(s, "flowdown-builds", "flow_build_b1", "profile.json.bak-20260612"),
    ]) {
      write(lookalike, "{}");
      expect(protectedReason(roots, lookalike), lookalike).toMatch(/^inside state\/(agents|flowdown-builds)$/u);
    }
    expect(protectedReason(roots, path.join(s, "plugin-state.json"))).toBe("holds state/plugin-state.json");
    expect(protectedReason(roots, path.join(s, "cron", "jobs.json"))).toBe("holds state/cron/jobs.json");
    expect(protectedReason(roots, path.join(s, "cron"))).toBe("holds state/cron/jobs.json");
    expect(protectedReason(roots, agents("bay/profile.json.bak-20260612-012820"))).toBeNull();

    // Links: an agent directory, a sessions directory and a copy itself, each pointing out of the tree.
    write(path.join(tree.outside, "agent-x", "profile.json.bak-1"), "outside");
    write(path.join(tree.outside, "agent-x", "sessions", "sessions.json.pre-fix-bak"), "outside");
    write(path.join(tree.outside, "sessions-y", "sessions.json.pre-fix-bak"), "outside");
    write(path.join(tree.outside, "copy-z"), "outside");
    fs.symlinkSync(path.join(tree.outside, "agent-x"), agents("linked-agent"));
    fs.mkdirSync(agents("linked-sessions"), { recursive: true });
    fs.symlinkSync(path.join(tree.outside, "sessions-y"), agents("linked-sessions/sessions"));
    fs.symlinkSync(path.join(tree.outside, "copy-z"), agents("main/sessions/sessions.json.linked-bak"));
    fs.mkdirSync(agents("linked-copy/sessions"), { recursive: true });
    fs.symlinkSync(path.join(tree.outside, "copy-z"), agents("linked-copy/sessions/sessions.json.premigration.bak"));
    fs.symlinkSync(path.join(tree.outside, "copy-z"), agents("bay/profile.json.bak-linked"));
    for (const linked of [
      agents("linked-agent/profile.json.bak-1"),
      agents("linked-agent/sessions/sessions.json.pre-fix-bak"),
      agents("linked-sessions/sessions/sessions.json.pre-fix-bak"),
      agents("main/sessions/sessions.json.linked-bak"),
      agents("linked-copy/sessions/sessions.json.premigration.bak"),
      agents("bay/profile.json.bak-linked"),
    ]) {
      expect(protectedReason(roots, linked), linked).toBe("inside state/agents");
    }
    // A directory named like a copy is not a copy.
    write(agents("main/sessions/sessions.json.dir-bak/inside.json"), "{}");
    write(agents("bay/profile.json.bak-dir/inside.json"), "{}");
    expect(protectedReason(roots, agents("main/sessions/sessions.json.dir-bak"))).toBe("inside state/agents");
    expect(protectedReason(roots, agents("bay/profile.json.bak-dir"))).toBe("inside state/agents");
    const planned = planJunk(roots).candidates.map((candidate) => candidate.path);
    expect(planned.some((candidate) => candidate.includes("linked"))).toBe(false);
    expect(planned.some((candidate) => candidate.includes("-dir"))).toBe(false);
    expect(planned.some((candidate) => candidate.includes(`${path.sep}flowdown-builds${path.sep}`))).toBe(false);

    runEasyInstanceConversion({ env: tree.env, log: quietLog() });
    for (const file of [
      "agent-x/profile.json.bak-1",
      "agent-x/sessions/sessions.json.pre-fix-bak",
      "sessions-y/sessions.json.pre-fix-bak",
      "copy-z",
    ]) {
      expect(fs.readFileSync(path.join(tree.outside, file), "utf8"), file).toBe("outside");
    }
    expect(fs.lstatSync(agents("main/sessions/sessions.json.linked-bak")).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(agents("linked-copy/sessions/sessions.json.premigration.bak")).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(agents("bay/profile.json.bak-linked")).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(agents("main/sessions/sessions.json.dir-bak/inside.json"), "utf8")).toBe("{}");
    expect(fs.readFileSync(path.join(s, "flowdown-builds", "flow_build_b1", "profile.json.bak-20260612"), "utf8")).toBe(
      "{}",
    );
  });

  it("takes nothing from an agents' tree that is itself a link", () => {
    const tree = easyTree();
    const s = tree.stateDir;
    fs.renameSync(path.join(s, "agents"), path.join(tree.outside, "agents"));
    fs.symlinkSync(path.join(tree.outside, "agents"), path.join(s, "agents"));
    const roots = resolveConversionRoots(tree.env);
    const planned = planJunk(roots).candidates.map((candidate) => candidate.path);
    expect(planned.filter((candidate) => candidate.startsWith(`${path.join(s, "agents")}${path.sep}`))).toEqual([]);
    for (const copy of [SESSION_INDEX_COPIES[1], "agents/bay/profile.json.bak-20260612-012820"]) {
      expect(protectedReason(roots, path.join(s, copy)), copy).toBe("inside state/agents");
    }
  });

  it("reads the session store's import marker under the store's own key", () => {
    const storePath = path.join(tmp, "state", "agents", "main", "sessions", "sessions.json");
    expect(sessionIndexImportMarkerKey("main")).toBe(migrationMarkerKey(storePath));
  });
});

describe("hostile workspace registrations", () => {
  it("renames and chmods nothing outside the converted roots, in the runtime-principal homes, or through a symlink", () => {
    const tree = easyTree();
    const s = tree.stateDir;
    write(path.join(s, "runtime-principals", "homes", "ocr-1", "ws", ".openclaw", "x"), "x");
    write(path.join(tree.outside, "linked", ".openclaw", "x"), "x");
    fs.symlinkSync(path.join(tree.outside, "linked"), path.join(tree.configHome, "workspaces", "linked"));
    const db = new DatabaseSync(path.join(s, "jobs", "orchestration.db"));
    db.prepare("INSERT INTO workspaces VALUES (?, ?, ?)").run(
      "w-principal",
      path.join(s, "runtime-principals", "homes", "ocr-1", "ws"),
      "p",
    );
    db.prepare("INSERT INTO workspaces VALUES (?, ?, ?)").run(
      "w-dots",
      OLD(tree, "workspaces/../../../outside/ws"),
      "d",
    );
    // A directory part way down that is a symlink out of the tree.
    write(path.join(tree.outside, "evil", "p2", ".openclaw", "x"), "x");
    fs.symlinkSync(path.join(tree.outside, "evil"), path.join(tree.configHome, "workspaces", "evil"));
    db.prepare("INSERT INTO workspaces VALUES (?, ?, ?)").run("w-evil", OLD(tree, "workspaces/evil/p2"), "e");
    db.close();
    // An agent's credential directory that is a symlink out of the tree.
    write(path.join(tree.outside, "agent-dir", "auth-profiles.json"), "{}", 0o644);
    fs.mkdirSync(path.join(s, "agents", "evil"), { recursive: true });
    fs.symlinkSync(path.join(tree.outside, "agent-dir"), path.join(s, "agents", "evil", "agent"));

    const outcome = runEasyInstanceConversion({ env: tree.env, log: quietLog() });
    expect(fs.lstatSync(path.join(s, "runtime-principals", "homes", "ocr-1", "ws", ".openclaw")).isDirectory()).toBe(
      true,
    );
    expect(fs.lstatSync(path.join(tree.outside, "linked", ".openclaw")).isDirectory()).toBe(true);
    expect(fs.lstatSync(path.join(tree.outside, "ws", ".openclaw")).isDirectory()).toBe(true);
    expect(fs.lstatSync(path.join(tree.outside, "evil", "p2", ".openclaw")).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(tree.outside, "evil", "p2", ".1p"))).toBe(false);
    expect(fs.statSync(path.join(tree.outside, "agent-dir", "auth-profiles.json")).mode & 0o777).toBe(0o644);
    expect(outcome).toMatchObject({ state: "completed" });
  });
});
