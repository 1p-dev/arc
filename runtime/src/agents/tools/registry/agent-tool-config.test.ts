import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getAgentToolConfig,
  loadToolConfigCache,
  setAgentToolConfig,
  TOOL_CONFIG_VERSION,
} from "./agent-tool-config.js";

/**
 * The per-agent tool-config store's one path fact: plugin-state.json is
 * found through the canon resolver and nothing else. The behaviour of the
 * store itself is pinned in platform-tests/unit/agent-tool-config-store.test.ts; this
 * file pins what the 2026-06-14 incident class is about -- a path that works
 * on one layout and lands somewhere else on another -- by driving the Player One
 * name the resolver honours and by reading the module's own imports.
 */

const here = path.dirname(fileURLToPath(import.meta.url));

let directory = "";
const previous: Record<string, string | undefined> = {};

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tool-config-canon-"));
  for (const name of ["PLAYER_ONE_STATE_DIR"]) {
    previous[name] = process.env[name];
    delete process.env[name];
  }
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  fs.rmSync(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("agent-tool-config resolves plugin-state.json through the canon", () => {
  it("writes and reads under PLAYER_ONE_STATE_DIR when only the Player One name is set", async () => {
    process.env.PLAYER_ONE_STATE_DIR = directory;
    loadToolConfigCache();

    await setAgentToolConfig("a", { group: "worker" });

    const stored = JSON.parse(fs.readFileSync(path.join(directory, "plugin-state.json"), "utf-8"));
    expect(stored.toolConfig.a.group).toBe("worker");
    expect(stored.toolConfigVersion).toBe(TOOL_CONFIG_VERSION);
    expect(getAgentToolConfig("a")?.group).toBe("worker");
  });

  it("follows the resolver, so a changed state dir is a different file", async () => {
    process.env.PLAYER_ONE_STATE_DIR = directory;
    loadToolConfigCache();
    await setAgentToolConfig("a", { group: "worker" });

    const other = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tool-config-canon-other-"));
    try {
      process.env.PLAYER_ONE_STATE_DIR = other;
      loadToolConfigCache();
      expect(getAgentToolConfig("a")).toBeNull();
      expect(fs.existsSync(path.join(other, "plugin-state.json"))).toBe(true);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it("opens no file of its own: the file's one owner finds the path through the canon and restates no layout", () => {
    const source = fs.readFileSync(path.join(here, "agent-tool-config.ts"), "utf-8");
    expect(source).toContain('from "../../agent-record/plugin-state-file.js"');
    expect(source).not.toMatch(/from "(node:)?fs/);
    const owner = fs.readFileSync(path.join(here, "../../agent-record/plugin-state-file.ts"), "utf-8");
    expect(owner).toContain('from "../../canon/paths.js"');
    expect(owner).toContain("playerOneStatePath(PLUGIN_STATE_BASENAME)");
    for (const text of [source, owner]) {
      expect(text).not.toMatch(/homedir\(/);
      expect(text).not.toMatch(/~\/\.1p|~\/\.1p|\/data\/state|\.1p\//);
      expect(text).not.toMatch(/from "(node:)?os"/);
    }
  });
});
