import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MemorySystemRow } from "../knowledge/memory-systems.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  createMemoryLegacyInboxAdmissionMigration,
  MEMORY_LEGACY_INBOX_ADMISSION_ID,
} from "./2026-09-30-memory-legacy-inbox-admission.js";
import type { PlayerOneMigrationLogger } from "./types.js";

/**
 * agency-agent#900 on upgrade: every modern Space's stranded legacy inbox
 * notes are admitted once, originals kept, and a note this Space has already
 * consolidated under the same name -- the copy an operator made by hand before
 * the fix -- is held back instead of consolidated twice. The registry is read
 * through a seam, like the orphan-settings migration's; the run history is the
 * real `1p.db` table.
 */
let directory: string;
let workspace: string;
const lines: string[] = [];
const log: PlayerOneMigrationLogger = {
  info: (message) => lines.push(`info:${message}`),
  warn: (message) => lines.push(`warn:${message}`),
};
const context = () => ({ db: getPlayerOneDb(), log });

function write(file: string, body: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

function primary(): MemorySystemRow {
  return {
    slug: "lena-mem",
    memory_id: "11111111-1111-4111-8111-111111111111",
    workspace_path: workspace,
    system_root: path.join(workspace, "memory"),
    is_legacy_engram: false,
    space_kind: "agent",
    owner_agent_id: "lena",
  } as MemorySystemRow;
}

function recordConsolidatedRun(slug: string, cleared: string[], finishedAt: number): void {
  getPlayerOneDb()
    .prepare(
      `INSERT INTO engram_runs
         (id, slug, trigger_kind, reason, status, queued_at, started_at, finished_at, session_key,
          inbox_items_cleared_json)
       VALUES (?, ?, 'automatic', 'files', 'completed', ?, ?, ?, ?, ?)`,
    )
    .run(
      `run-${finishedAt}`,
      slug,
      finishedAt - 60_000,
      finishedAt - 30_000,
      finishedAt,
      `agent:engram:${slug}`,
      JSON.stringify(cleared),
    );
}

function activeInbox(): string[] {
  return fs.readdirSync(path.join(workspace, "memory", "memory", "inbox")).toSorted();
}

beforeEach(() => {
  lines.length = 0;
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "memory-legacy-inbox-migration-"));
  workspace = path.join(directory, "workspaces", "lena");
  fs.mkdirSync(path.join(workspace, "memory", "memory", "inbox"), { recursive: true });
  fs.mkdirSync(path.join(workspace, "memory", "system"), { recursive: true });
  setPlayerOneDbPathForTests(path.join(directory, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("the memory legacy inbox admission migration", () => {
  it("has an id matching its file name", () => {
    const migration = createMemoryLegacyInboxAdmissionMigration({ registry: () => [] });
    expect(migration.id).toBe(MEMORY_LEGACY_INBOX_ADMISSION_ID);
    expect(migration.kind).toBe("boot-once");
  });

  it("admits stranded notes into the registered inbox, keeps the originals, and is idempotent", () => {
    const row = primary();
    write(path.join(workspace, "engram", "inbox", "2026-07-08-a.md"), "a\n");
    write(path.join(workspace, "fold", "engram", "inbox", "2026-07-12-b.md"), "b\n");
    const migration = createMemoryLegacyInboxAdmissionMigration({ registry: () => [row] });

    expect(migration.verify(context())).toBe(false);
    migration.run(context());

    expect(activeInbox()).toEqual(["2026-07-08-a.md", "2026-07-12-b.md"]);
    expect(fs.existsSync(path.join(workspace, "engram", "inbox", "2026-07-08-a.md"))).toBe(true);
    expect(fs.existsSync(path.join(workspace, "fold", "engram", "inbox", "2026-07-12-b.md"))).toBe(true);
    expect(migration.verify(context())).toBe(true);
    expect(lines.some((line) => line.startsWith("info:") && line.includes("lena-mem: admitted 2"))).toBe(true);

    // Engram consolidates the copies; nothing comes back on a second pass.
    fs.rmSync(path.join(workspace, "memory", "memory", "inbox"), { recursive: true });
    fs.mkdirSync(path.join(workspace, "memory", "memory", "inbox"));
    migration.run(context());
    expect(activeInbox()).toEqual([]);
  });

  it("holds back a note this Space already consolidated under the same name, and reports it as a remainder", () => {
    const row = primary();
    write(path.join(workspace, "engram", "inbox", "copied-by-hand.md"), "x\n");
    write(path.join(workspace, "engram", "inbox", "never-seen.md"), "y\n");
    recordConsolidatedRun("lena-mem", ["copied-by-hand.md"], Date.parse("2026-09-20T10:00:00.000Z"));
    recordConsolidatedRun("someone-else", ["never-seen.md"], Date.parse("2026-09-21T10:00:00.000Z"));
    const migration = createMemoryLegacyInboxAdmissionMigration({ registry: () => [row] });

    migration.run(context());

    expect(activeInbox()).toEqual(["never-seen.md"]);
    expect(migration.verify(context())).toBe(false);
    const ledger = JSON.parse(fs.readFileSync(path.join(workspace, "memory", "system", "legacy-inbox.json"), "utf8"));
    expect(ledger.entries).toContainEqual(
      expect.objectContaining({
        name: "copied-by-hand.md",
        state: "held",
        why: expect.stringContaining("2026-09-20"),
      }),
    );
  });

  it("leaves legacy Spaces and an unreadable registry alone", () => {
    write(path.join(workspace, "engram", "inbox", "note.md"), "n\n");
    const legacy = { ...primary(), is_legacy_engram: true };

    createMemoryLegacyInboxAdmissionMigration({ registry: () => [legacy] }).run(context());
    const unreadable = createMemoryLegacyInboxAdmissionMigration({ registry: () => null });
    unreadable.run(context());

    expect(activeInbox()).toEqual([]);
    expect(unreadable.verify(context())).toBe(true);
    expect(lines.some((line) => line.startsWith("warn:") && line.includes("could not be read"))).toBe(true);
  });
});
