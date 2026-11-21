import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_HARNESS_PRACTICES } from "../agents/agent-harness/practices.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { resolveAllAgentsFilePath, resolveHarnessAgentsFilePath } from "../instructions/store.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import { HARNESS_AGENTS_PRACTICES_ID, migration } from "./2026-11-21-harness-agents-practices.js";
import { PLAYER_ONE_MIGRATIONS, runPlayerOneMigrations } from "./index.js";
import type { PlayerOneMigrationLogger } from "./types.js";

/**
 * The one shared practices file for every harness agent (Frank, 21 Nov 2026),
 * written once beside ALL-AGENTS.md, driven through the common runner as boot
 * drives it: a fresh install gets the default set, and a file the operator
 * edited, emptied or removed is never written again.
 */

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
let stateDir = "";
let savedStateDir: string | undefined;
let lines: string[] = [];
const log: PlayerOneMigrationLogger = { info: (line) => lines.push(line), warn: (line) => lines.push(`warn: ${line}`) };

function boot() {
  return runPlayerOneMigrations({ migrations: [migration], log }).results;
}

const practices = () => fs.readFileSync(resolveHarnessAgentsFilePath(), "utf8");

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-practices-"));
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  closePlayerOneDb();
  claimGatewayProcessOwnership();
  lines = [];
});

afterEach(() => {
  delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
  closePlayerOneDb();
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("the harness agents' practices file, written once", () => {
  it("is registered with the common runner, and sits beside ALL-AGENTS.md", () => {
    expect(PLAYER_ONE_MIGRATIONS.map((entry) => entry.id)).toContain(HARNESS_AGENTS_PRACTICES_ID);
    expect(path.dirname(resolveHarnessAgentsFilePath())).toBe(path.dirname(resolveAllAgentsFilePath()));
    expect(path.basename(resolveHarnessAgentsFilePath())).toBe("HARNESS-AGENTS.md");
  });

  it("is written with the default set on a fresh install", () => {
    expect(boot()).toEqual([expect.objectContaining({ outcome: "ran", verified: true })]);
    expect(practices()).toBe(DEFAULT_HARNESS_PRACTICES);
    expect(lines).toContainEqual(expect.stringContaining("evt=harness_agents_practices written=true"));
  });

  it("keeps an edit, an emptied file and a removed one across later boots", () => {
    boot();
    fs.writeFileSync(resolveHarnessAgentsFilePath(), "- Use pnpm, never npm.\n");
    expect(boot()).toEqual([expect.objectContaining({ outcome: "already-marked" })]);
    expect(practices()).toBe("- Use pnpm, never npm.\n");

    fs.writeFileSync(resolveHarnessAgentsFilePath(), "");
    boot();
    expect(practices()).toBe("");

    fs.rmSync(resolveHarnessAgentsFilePath());
    boot();
    expect(fs.existsSync(path.join(stateDir, "HARNESS-AGENTS.md"))).toBe(false);
  });

  it("never writes over a file that was there before it, an empty one included", () => {
    fs.writeFileSync(path.join(stateDir, "HARNESS-AGENTS.md"), "");
    expect(boot()).toEqual([expect.objectContaining({ outcome: "adopted" })]);
    expect(practices()).toBe("");
  });

  // Hostile: a link at the name is never written through.
  it("leaves a link at its name alone, and writes nothing through it", () => {
    const outside = path.join(stateDir, "elsewhere.md");
    fs.writeFileSync(outside, "outside\n");
    fs.symlinkSync(outside, path.join(stateDir, "HARNESS-AGENTS.md"));
    boot();
    expect(fs.readFileSync(outside, "utf8")).toBe("outside\n");
    expect(fs.lstatSync(path.join(stateDir, "HARNESS-AGENTS.md")).isSymbolicLink()).toBe(true);
  });
});
