import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_HARNESS_INSTRUCTIONS } from "../agents/agent-harness/home.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../agents/agent-harness/store.js";
import { playerOneWorkspaceDir } from "../canon/paths.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import {
  earlierDefaultHarnessInstructions,
  HARNESS_HOME_DEFAULT_INSTRUCTIONS_ID,
  migration,
} from "./2026-11-21-harness-home-default-instructions.js";
import { PLAYER_ONE_MIGRATIONS, runPlayerOneMigrations } from "./index.js";
import type { PlayerOneMigrationLogger } from "./types.js";

/**
 * The one-time move of the harness agents' AGENTS.md to the new one-line
 * default (Frank, 21 Nov 2026), driven through the common runner as boot
 * drives it: only a file that is still the old default byte for byte is
 * replaced; a customised, blanked or removed one is left as it is, and nothing
 * is decided or written through a link.
 */

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
const ENV_KEYS = ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_HOME"] as const;
const saved = new Map<string, string | undefined>();
let scratch = "";
let lines: string[] = [];
const log: PlayerOneMigrationLogger = { info: (line) => lines.push(line), warn: (line) => lines.push(`warn: ${line}`) };

function boot() {
  return runPlayerOneMigrations({ migrations: [migration], log }).results;
}

/** A harness agent's home holding `agents` as its AGENTS.md, or none when it is null. */
async function home(agentId: string, agents: string | null): Promise<string> {
  await setAgentHarness(defaultAgentHarnessRow(agentId, "claude"));
  const dir = playerOneWorkspaceDir(agentId);
  fs.mkdirSync(dir, { recursive: true });
  if (agents !== null) {
    fs.writeFileSync(path.join(dir, "AGENTS.md"), agents);
  }
  return dir;
}

const agentsOf = (dir: string) => fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8");

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "harness-home-instructions-"));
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

describe("the harness agents' old default AGENTS.md becomes the one line, once", () => {
  it("is registered with the common runner, which every install runs at boot", () => {
    expect(PLAYER_ONE_MIGRATIONS.map((entry) => entry.id)).toContain(HARNESS_HOME_DEFAULT_INSTRUCTIONS_ID);
  });

  it("replaces the old default, whatever name heads it, and leaves a customised, blank or removed one", async () => {
    const claude = await home("claude", earlierDefaultHarnessInstructions("Claude Code"));
    const robin = await home("robin", earlierDefaultHarnessInstructions("Robin"));
    const customised = `${earlierDefaultHarnessInstructions("Kit")}Always run the linter.\n`;
    const kit = await home("kit", customised);
    const blank = await home("wren", "");
    const removed = await home("pip", null);
    // An ordinary agent's workspace is not a harness home.
    const scout = playerOneWorkspaceDir("scout");
    fs.mkdirSync(scout, { recursive: true });
    fs.writeFileSync(path.join(scout, "AGENTS.md"), earlierDefaultHarnessInstructions("Scout"));
    expect(migration.verify({ db: undefined as never, log })).toBe(false);

    expect(boot()).toEqual([expect.objectContaining({ outcome: "ran", verified: true })]);

    expect(agentsOf(claude)).toBe(DEFAULT_HARNESS_INSTRUCTIONS);
    expect(agentsOf(robin)).toBe(DEFAULT_HARNESS_INSTRUCTIONS);
    expect(agentsOf(kit)).toBe(customised);
    expect(agentsOf(blank)).toBe("");
    expect(fs.existsSync(path.join(removed, "AGENTS.md"))).toBe(false);
    expect(agentsOf(scout)).toBe(earlierDefaultHarnessInstructions("Scout"));
    expect(fs.readdirSync(claude)).toEqual(["AGENTS.md"]);
    expect(lines).toContainEqual(expect.stringContaining("evt=harness_home_default_instructions replaced=2"));
  });

  // Hostile: the home is agent-writable, so its AGENTS.md may be a link to a file elsewhere.
  it("neither reads nor writes through a link or a hard link", async () => {
    const dir = await home("claude", null);
    const outside = path.join(scratch, "elsewhere.md");
    fs.writeFileSync(outside, earlierDefaultHarnessInstructions("Claude Code"));
    fs.symlinkSync(outside, path.join(dir, "AGENTS.md"));
    const hard = await home("codex", null);
    const shared = path.join(scratch, "shared.md");
    fs.writeFileSync(shared, earlierDefaultHarnessInstructions("Codex"));
    fs.linkSync(shared, path.join(hard, "AGENTS.md"));

    boot();

    expect(fs.readFileSync(outside, "utf8")).toBe(earlierDefaultHarnessInstructions("Claude Code"));
    expect(fs.lstatSync(path.join(dir, "AGENTS.md")).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(shared, "utf8")).toBe(earlierDefaultHarnessInstructions("Codex"));
  });

  it("runs once: an old default put back afterwards stays", async () => {
    const dir = await home("claude", earlierDefaultHarnessInstructions("Claude Code"));
    boot();
    fs.writeFileSync(path.join(dir, "AGENTS.md"), earlierDefaultHarnessInstructions("Claude Code"));
    expect(boot()).toEqual([expect.objectContaining({ outcome: "already-marked" })]);
    expect(agentsOf(dir)).toBe(earlierDefaultHarnessInstructions("Claude Code"));
  });
});
