import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PLUGIN_STATE_BASENAME, PluginStateUnreadableError } from "../agent-record/plugin-state-file.js";
import { persistPreloadSkills } from "./preload-skills.js";

let stateDir: string;
let savedStateDir: string | undefined;

function readState(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(stateDir, PLUGIN_STATE_BASENAME), "utf-8"));
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "preload-skills-"));
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
});

afterEach(() => {
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("persistPreloadSkills", () => {
  it("creates plugin-state.json under the state dir on first write", async () => {
    await persistPreloadSkills("scout", ["github", "fold-api"]);
    expect(readState()).toEqual({ preloadSkills: { scout: ["github", "fold-api"] } });
    expect(fs.readFileSync(path.join(stateDir, PLUGIN_STATE_BASENAME), "utf-8").endsWith("\n")).toBe(true);
  });

  it("keeps the other keys and the other agents' lists, replacing only this agent's", async () => {
    fs.writeFileSync(
      path.join(stateDir, PLUGIN_STATE_BASENAME),
      JSON.stringify({
        ownerAgent: { bay: "main" },
        preloadSkills: { main: ["a"], scout: ["old"] },
      }),
    );
    await persistPreloadSkills("scout", ["new"]);
    expect(readState()).toEqual({
      ownerAgent: { bay: "main" },
      preloadSkills: { main: ["a"], scout: ["new"] },
    });
  });

  it("an unreadable state file is not written over: the write is refused and the file stays", async () => {
    // It used to be read as empty, and the write then left this one key in a
    // file that had held every agent's tool settings.
    fs.writeFileSync(path.join(stateDir, PLUGIN_STATE_BASENAME), "{not json");
    await expect(persistPreloadSkills("scout", [])).rejects.toBeInstanceOf(PluginStateUnreadableError);
    expect(fs.readFileSync(path.join(stateDir, PLUGIN_STATE_BASENAME), "utf-8")).toBe("{not json");
  });
});
