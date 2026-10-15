import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OPERATOR_AGENT_NOTES_MAX_BYTES, readOperatorCardNotes, updateContact } from "../flowdown/runtime/contacts.js";
import { ensureOperatorCard } from "../flowdown/runtime/operator-card.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb, getPlayerOneDb } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { restoreStateDirEnv, setStateDirEnv, snapshotStateDirEnv } from "../test-helpers/state-dir-env.js";
import {
  createOperatorNotesFromMainUserMdMigration,
  OPERATOR_NOTES_FROM_MAIN_USER_MD_ID,
  SHIPPED_USER_MD_TEMPLATE_DIGESTS,
  userMdTemplateDigest,
} from "./2026-09-24-operator-notes-from-main-user-md.js";
import {
  PLAYER_ONE_MIGRATIONS,
  playerOneMigrationMarkerKey,
  preparePlayerOneMigrations,
  runPlayerOneMigrations,
} from "./index.js";
import type { PlayerOneMigrationLogger } from "./types.js";

/**
 * MAIN's USER.md moves into the operator card's notes for agents once, through
 * the common runner exactly as boot drives it, verbatim and only into empty
 * notes. Fixture text only: no real USER.md is read here.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATES_DIR = path.resolve(
  here,
  "..",
  "..",
  "assets",
  "version-updates",
  "2026",
  "0.3.257",
  "user-md-templates",
);
const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
const NOTES = "# About the operator\r\n\r\n- Call them Ada.\n- Prefers short answers.\n";

let root: string;
let mainWorkspace: string;
let stateSnapshot: ReturnType<typeof snapshotStateDirEnv>;
let lines: string[];
const log: PlayerOneMigrationLogger = { info: (line) => lines.push(line), warn: (line) => lines.push(`warn: ${line}`) };
const migration = () => createOperatorNotesFromMainUserMdMigration({ mainWorkspace: () => mainWorkspace });

async function boot() {
  const migrations = [migration()];
  const prepared = await preparePlayerOneMigrations({ migrations, log });
  return runPlayerOneMigrations({ migrations, log, prepared });
}

function marker(): Record<string, unknown> | undefined {
  const row = getPlayerOneDb()
    .prepare("SELECT value FROM player_one_meta WHERE key = ?")
    .get(playerOneMigrationMarkerKey(OPERATOR_NOTES_FROM_MAIN_USER_MD_ID)) as { value?: string } | undefined;
  return row?.value ? (JSON.parse(row.value) as Record<string, unknown>) : undefined;
}

function notes(): string | null | undefined {
  return readOperatorCardNotes(ensureOperatorCard().id)?.agentNotes;
}

function writeUserMd(text: string): string {
  const file = path.join(mainWorkspace, "USER.md");
  fs.writeFileSync(file, text);
  return file;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "operator-notes-migration-"));
  mainWorkspace = path.join(root, "workspaces", "main");
  fs.mkdirSync(mainWorkspace, { recursive: true });
  stateSnapshot = snapshotStateDirEnv();
  setStateDirEnv(path.join(root, "state"));
  closePlayerOneDb();
  setOrchestrationDbPathForTests(":memory:");
  claimGatewayProcessOwnership();
  lines = [];
});

afterEach(() => {
  delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  restoreStateDirEnv(stateSnapshot);
  fs.rmSync(root, { recursive: true, force: true });
});

describe("main's USER.md into the operator card's notes", () => {
  it("is registered with the common runner, which every install runs at boot", () => {
    expect(PLAYER_ONE_MIGRATIONS.map((entry) => entry.id)).toContain(OPERATOR_NOTES_FROM_MAIN_USER_MD_ID);
  });

  it("copies the file verbatim into empty notes once, marks it, and keeps the file", async () => {
    const file = writeUserMd(NOTES);
    const summary = await boot();
    expect(summary.results).toEqual([
      expect.objectContaining({ id: OPERATOR_NOTES_FROM_MAIN_USER_MD_ID, outcome: "ran", verified: true }),
    ]);
    expect(marker()).toMatchObject({ outcome: "ran", kind: "boot-once" });
    // Byte for byte: nothing parsed, not even the line endings.
    expect(notes()).toBe(NOTES);
    expect(fs.readFileSync(file, "utf8")).toBe(NOTES);
    expect(lines.filter((line) => line.includes("copied verbatim"))).toHaveLength(1);
  });

  it("never runs again once marked, even after the notes were cleared and the file changed", async () => {
    writeUserMd(NOTES);
    await boot();
    updateContact(ensureOperatorCard().id, { agentNotes: null });
    writeUserMd("# Changed later");
    lines = [];
    const second = await boot();
    expect(second.results[0]?.outcome).toBe("already-marked");
    expect(notes()).toBeNull();
    expect(lines).toEqual([]);
  });

  it("is idempotent after an interrupted run: the write landed, the marker did not", async () => {
    writeUserMd(NOTES);
    const once = migration();
    const prepared = await preparePlayerOneMigrations({ migrations: [once], log });
    once.run({ db: getPlayerOneDb(), log, prepared: prepared.get(OPERATOR_NOTES_FROM_MAIN_USER_MD_ID) });
    expect(marker()).toBeUndefined();
    const summary = await boot();
    expect(summary.results[0]).toMatchObject({ outcome: "adopted", verified: true });
    expect(notes()).toBe(NOTES);
  });

  it("leaves notes the card already has alone", async () => {
    updateContact(ensureOperatorCard().id, { agentNotes: "- The operator's own." });
    writeUserMd(NOTES);
    const summary = await boot();
    expect(summary.results[0]).toMatchObject({ outcome: "adopted", verified: true });
    expect(notes()).toBe("- The operator's own.");
  });

  it("marks without writing when there is no USER.md, or one that is an untouched template", async () => {
    expect((await boot()).results[0]).toMatchObject({ outcome: "adopted", verified: true });
    closePlayerOneDb();
    fs.rmSync(path.join(root, "state"), { recursive: true, force: true });
    writeUserMd(`\r\n${fs.readFileSync(path.join(TEMPLATES_DIR, "main.md"), "utf8")}\n\n`);
    expect((await boot()).results[0]).toMatchObject({ outcome: "adopted", verified: true });
    expect(notes()).toBeNull();
  });

  it("leaves notes past the cap for the platform update, saying so once and still marking", async () => {
    writeUserMd("x".repeat(OPERATOR_AGENT_NOTES_MAX_BYTES + 1));
    const summary = await boot();
    expect(summary.results[0]).toMatchObject({ outcome: "ran", verified: false });
    expect(notes()).toBeNull();
    expect(lines.filter((line) => line.startsWith("warn:") && line.includes("notes_too_long"))).toHaveLength(1);
    expect(marker()).toMatchObject({ outcome: "ran" });
  });

  it("defers to the next boot when it was not prepared, writing nothing and no marker", () => {
    writeUserMd(NOTES);
    const summary = runPlayerOneMigrations({ migrations: [migration()], log });
    expect(summary.results[0]).toMatchObject({ outcome: "failed" });
    expect(marker()).toBeUndefined();
    expect(notes()).toBeNull();
  });

  it("knows every template the platform shipped, by the digest of its text", () => {
    const shipped = fs
      .readdirSync(TEMPLATES_DIR)
      .filter((name) => name.endsWith(".md"))
      .map((name) => userMdTemplateDigest(fs.readFileSync(path.join(TEMPLATES_DIR, name), "utf8")));
    expect(shipped.length).toBe(4);
    expect(new Set(shipped)).toEqual(SHIPPED_USER_MD_TEMPLATE_DIGESTS);
  });
});
