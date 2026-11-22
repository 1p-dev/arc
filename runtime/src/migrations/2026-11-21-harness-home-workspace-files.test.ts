import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultAgentHarnessRow, setAgentHarness } from "../agents/agent-harness/store.js";
import { DEFAULT_SENTRY_TEMPLATE } from "../agents/workspace.js";
import { playerOneWorkspaceDir } from "../canon/paths.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import {
  createHarnessHomeWorkspaceFilesMigration,
  HARNESS_HOME_WORKSPACE_FILES_ID,
} from "./2026-11-21-harness-home-workspace-files.js";
import { PLAYER_ONE_MIGRATIONS, preparePlayerOneMigrations, runPlayerOneMigrations } from "./index.js";
import type { PlayerOneMigrationLogger } from "./types.js";

/**
 * The one-time removal of the BOOTSTRAP.md and SENTRY.md a turn seeded into a
 * harness agent's home, driven through the common runner as boot drives it:
 * a copy still as Arc seeded it goes, an edited one stays, an ordinary agent's
 * workspace is not touched, and nothing is decided through a link.
 */

const BOOTSTRAP = "# BOOTSTRAP.md\n\nA new operator just arrived. You are the lead agent.\n";
const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
const ENV_KEYS = ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_HOME"] as const;
const saved = new Map<string, string | undefined>();
let scratch = "";
let lines: string[] = [];
const log: PlayerOneMigrationLogger = { info: (line) => lines.push(line), warn: (line) => lines.push(`warn: ${line}`) };
const migration = createHarnessHomeWorkspaceFilesMigration({ bootstrapTemplate: async () => BOOTSTRAP });

async function boot() {
  const migrations = [migration];
  const prepared = await preparePlayerOneMigrations({ migrations, log });
  return runPlayerOneMigrations({ migrations, log, prepared }).results;
}

/** A harness agent's home as a first turn on the earlier build left it. */
async function seededHome(agentId: string): Promise<string> {
  await setAgentHarness(defaultAgentHarnessRow(agentId, "codex"));
  const home = playerOneWorkspaceDir(agentId);
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "AGENTS.md"), "You're working in Arc.\n");
  fs.writeFileSync(path.join(home, "BOOTSTRAP.md"), BOOTSTRAP);
  fs.writeFileSync(path.join(home, "SENTRY.md"), DEFAULT_SENTRY_TEMPLATE);
  return home;
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "harness-home-files-"));
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_STATE_DIR = scratch;
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
  closePlayerOneDb();
  claimGatewayProcessOwnership();
  lines = [];
});

afterEach(() => {
  delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
  closePlayerOneDb();
  for (const [key, value] of saved) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("Arc's workspace files leave the harness homes, once", () => {
  it("is registered with the common runner, which every install runs at boot", () => {
    expect(PLAYER_ONE_MIGRATIONS.map((entry) => entry.id)).toContain(HARNESS_HOME_WORKSPACE_FILES_ID);
  });

  it("removes the copies still as Arc seeded them, and keeps an edited one and the agent's own files", async () => {
    const claude = await seededHome("claude");
    const codex = await seededHome("codex");
    fs.writeFileSync(path.join(codex, "SENTRY.md"), `${DEFAULT_SENTRY_TEMPLATE}- check the nightly build\n`);
    // An ordinary agent's workspace is its own business.
    const scout = playerOneWorkspaceDir("scout");
    fs.mkdirSync(scout, { recursive: true });
    fs.writeFileSync(path.join(scout, "BOOTSTRAP.md"), BOOTSTRAP);

    expect(await boot()).toEqual([expect.objectContaining({ outcome: "ran", verified: true })]);

    expect(fs.readdirSync(claude)).toEqual(["AGENTS.md"]);
    expect(fs.readdirSync(codex).toSorted()).toEqual(["AGENTS.md", "SENTRY.md"]);
    expect(fs.readFileSync(path.join(codex, "SENTRY.md"), "utf8")).toContain("nightly build");
    expect(fs.existsSync(path.join(scout, "BOOTSTRAP.md"))).toBe(true);
    expect(lines).toContainEqual(expect.stringContaining("evt=harness_home_workspace_files removed=3"));
  });

  it("is marked without running where no home holds one", async () => {
    await setAgentHarness(defaultAgentHarnessRow("claude", "claude"));
    expect(await boot()).toEqual([expect.objectContaining({ outcome: "adopted" })]);
  });

  // Hostile: the home is agent-writable, so a name there may be a link to a file elsewhere.
  it("decides nothing through a link or a hard link, and removes nothing outside the home", async () => {
    const home = await seededHome("claude");
    const outside = path.join(scratch, "elsewhere");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "BOOTSTRAP.md"), BOOTSTRAP);
    fs.writeFileSync(path.join(outside, "SENTRY.md"), DEFAULT_SENTRY_TEMPLATE);
    fs.rmSync(path.join(home, "BOOTSTRAP.md"));
    fs.symlinkSync(path.join(outside, "BOOTSTRAP.md"), path.join(home, "BOOTSTRAP.md"));
    fs.rmSync(path.join(home, "SENTRY.md"));
    fs.linkSync(path.join(outside, "SENTRY.md"), path.join(home, "SENTRY.md"));

    await boot();

    expect(fs.readFileSync(path.join(outside, "BOOTSTRAP.md"), "utf8")).toBe(BOOTSTRAP);
    expect(fs.readFileSync(path.join(outside, "SENTRY.md"), "utf8")).toBe(DEFAULT_SENTRY_TEMPLATE);
    expect(fs.lstatSync(path.join(home, "BOOTSTRAP.md")).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(home, "SENTRY.md"))).toBe(true);
  });

  it("runs once: a file put back afterwards stays", async () => {
    const home = await seededHome("claude");
    await boot();
    fs.writeFileSync(path.join(home, "SENTRY.md"), DEFAULT_SENTRY_TEMPLATE);
    expect(await boot()).toEqual([expect.objectContaining({ outcome: "already-marked" })]);
    expect(fs.existsSync(path.join(home, "SENTRY.md"))).toBe(true);
  });
});

// Security review of lane H, L5: a home swapped for a link, even to another agent's workspace inside the root.
describe("a harness home that is a link", () => {
  it("is left alone, and does not stop the step for the other homes", async () => {
    const scout = playerOneWorkspaceDir("scout");
    fs.mkdirSync(scout, { recursive: true });
    fs.writeFileSync(path.join(scout, "BOOTSTRAP.md"), BOOTSTRAP);
    await setAgentHarness(defaultAgentHarnessRow("claude", "claude"));
    fs.symlinkSync(scout, playerOneWorkspaceDir("claude"));
    const codex = await seededHome("codex");

    expect(await boot()).toEqual([expect.objectContaining({ outcome: "ran" })]);

    expect(fs.readFileSync(path.join(scout, "BOOTSTRAP.md"), "utf8")).toBe(BOOTSTRAP);
    expect(fs.readdirSync(codex)).toEqual(["AGENTS.md"]);
    expect(lines).toContainEqual(expect.stringContaining("harness_home_workspace_files_skipped homes=claude"));
  });
});
