/**
 * The skills an agent's prompt prefix already holds are its effective
 * force-loaded set, read the way the prompt builder reads it. The search leaves
 * them out and `skills_load` skips them (`sync.ts`, `tools/load.ts`); the name
 * pattern `nano-*` that stood in for this set until the hydrated search is not
 * consulted anywhere.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PROMPT_CONFIG_FILENAME,
  clearPromptConfigCache,
  getDefaultForceLoadedSkills,
} from "../prompt-config/config.js";
import { resolvePrefixHeldSkills } from "./prefix-held.js";

let home: string;
let workspace: string;
const saved: Record<string, string | undefined> = {};

function writeConfig(forceLoaded: string[]): void {
  writeFileSync(
    join(workspace, PROMPT_CONFIG_FILENAME),
    JSON.stringify({
      version: 2,
      basePrompt: { mode: "custom" },
      bootstrap: { standard: {}, custom: [] },
      plugin: { jobContext: false, skillPreload: true },
      skills: { forceLoaded, hinted: [] },
    }),
    "utf8",
  );
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "prefix-held-"));
  for (const key of ["PLAYER_ONE_HOME", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_WORKSPACE_DIR"]) {
    saved[key] = process.env[key];
  }
  process.env.PLAYER_ONE_HOME = home;
  process.env.PLAYER_ONE_STATE_DIR = join(home, "state");
  delete process.env.PLAYER_ONE_WORKSPACE_DIR;
  workspace = join(home, ".1p", "workspaces", "analyst");
  mkdirSync(workspace, { recursive: true });
  clearPromptConfigCache();
});

afterEach(() => {
  clearPromptConfigCache();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  rmSync(home, { recursive: true, force: true });
});

describe("the skills an agent's prefix holds", () => {
  it("are nothing for a caller with no agent id", async () => {
    expect([...(await resolvePrefixHeldSkills(undefined, workspace))]).toEqual([]);
    expect([...(await resolvePrefixHeldSkills("", workspace))]).toEqual([]);
  });

  it("are the role's default force-loaded list when the workspace has no prompt config", async () => {
    for (const agentId of ["main", "coder"]) {
      const held = await resolvePrefixHeldSkills(agentId, workspace);
      expect([...held].toSorted(), agentId).toEqual(getDefaultForceLoadedSkills(agentId).toSorted());
      // The control: a list that came back empty would pass the line above for
      // a role whose defaults were empty, and say nothing for the rest.
      expect(held.size, agentId).toBeGreaterThan(0);
    }
  });

  it("are the same list with no workspace at all", async () => {
    const held = await resolvePrefixHeldSkills("main");
    expect([...held].toSorted()).toEqual(getDefaultForceLoadedSkills("main").toSorted());
  });

  it("follow the agent's own prompt config, so a skill it force-loads is held and one it does not is not", async () => {
    writeConfig(["house-rules"]);

    const held = await resolvePrefixHeldSkills("analyst", workspace);

    expect(held.has("house-rules")).toBe(true);
    expect(held.has("not-force-loaded-anywhere")).toBe(false);
  });

  it("are not decided by a name: a nano-* skill is held only where the list holds it", async () => {
    // Main's stack carries nano skills a custom list does not: those are not
    // held by the analyst, and a search for one finds it.
    writeConfig(["house-rules"]);
    const held = await resolvePrefixHeldSkills("analyst", workspace);

    const mainNanos = getDefaultForceLoadedSkills("main").filter((name) => name.startsWith("nano-"));
    const notHeld = mainNanos.filter((name) => !held.has(name));
    expect(notHeld.length).toBeGreaterThan(0);
    // Held is the other direction of the same fact: a skill with no nano- in its
    // name is held when the list says so.
    expect(held.has("house-rules")).toBe(true);
  });

  it("fall back to the role's defaults when the prompt config cannot be read", async () => {
    writeFileSync(join(workspace, PROMPT_CONFIG_FILENAME), "{ not json", "utf8");

    const held = await resolvePrefixHeldSkills("coder", workspace);

    expect([...held].toSorted()).toEqual(getDefaultForceLoadedSkills("coder").toSorted());
  });
});
