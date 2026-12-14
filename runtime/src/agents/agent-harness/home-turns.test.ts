import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { playerOneWorkspaceDir } from "../../canon/paths.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import { ensureAgentWorkspace } from "../workspace.js";
import { seedHarnessHome } from "./home.js";
import { defaultAgentHarnessRow, setAgentHarness } from "./store.js";

/**
 * A turn never writes into a harness agent's home. Every turn path (a chat's
 * reply, the `agent` command, `agents.create` and `agents.update`, a scheduled
 * run) asks `ensureAgentWorkspace` for the agent's workspace with its id, which
 * the function requires, and the function decides from the harness row, so
 * this pins all of them at the one place they meet. On instance.example.com a first chat
 * with `claude` wrote main's onboarding playbook (BOOTSTRAP.md) and a SENTRY.md
 * into its home (Frank, 21 Nov 2026).
 */

const ARC_WORKSPACE_FILES = ["BOOTSTRAP.md", "SENTRY.md", "USER.md", "MEMORY.md"];
const ENV_KEYS = ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_HOME"] as const;
let scratch = "";
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "harness-home-turns-"));
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_STATE_DIR = scratch;
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
  closePlayerOneDb();
});

afterEach(() => {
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

async function harnessHome(agentId: string): Promise<string> {
  await setAgentHarness(defaultAgentHarnessRow(agentId, "claude"));
  const home = playerOneWorkspaceDir(agentId);
  await seedHarnessHome({ home, instructions: "You're working in Arc.\n" });
  return home;
}

async function turn(agentId: string, dir: string) {
  return await ensureAgentWorkspace({ dir, ensureBootstrapFiles: true, agentId });
}

describe("a turn of a harness agent", () => {
  it("writes none of Arc's workspace files into its home, on its first turn or any after", async () => {
    const home = await harnessHome("claude");
    for (let n = 0; n < 3; n += 1) {
      const result = await turn("claude", home);
      expect(result.bootstrapPath, `turn ${n}`).toBeUndefined();
    }
    expect(fs.readdirSync(home).toSorted()).toEqual(["AGENTS.md"]);
    expect(fs.readFileSync(path.join(home, "AGENTS.md"), "utf8")).toBe("You're working in Arc.\n");
  });

  it("re-creates no AGENTS.md that was deleted, and fills no blank one", async () => {
    const home = await harnessHome("robin");
    fs.rmSync(path.join(home, "AGENTS.md"));
    fs.writeFileSync(path.join(home, "ROLE.md"), "");
    await turn("robin", home);
    expect(fs.readdirSync(home)).toEqual(["ROLE.md"]);
    expect(fs.readFileSync(path.join(home, "ROLE.md"), "utf8")).toBe("");
  });

  it("CONTROL: an ordinary agent's fresh workspace is still seeded", async () => {
    const dir = playerOneWorkspaceDir("scout");
    await turn("scout", dir);
    const present = fs.readdirSync(dir).filter((name) => [...ARC_WORKSPACE_FILES, "AGENTS.md"].includes(name));
    expect(present).toEqual(expect.arrayContaining(["AGENTS.md", "SENTRY.md"]));
  });
});
