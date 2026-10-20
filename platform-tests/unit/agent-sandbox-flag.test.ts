/**
 * "Is this agent sandboxed?" -- the flag every clamp hangs off.
 *
 * context_search scope clamping, workspace_write_file's protected paths, the
 * owner-only edit guard and the UI lock all branch on this one predicate, so a
 * false negative silently un-jails an agent. The 2026-04-18 incident is the
 * shape to keep pinned: `sandbox: {mode: "off"}` is Player One's explicit "not
 * sandboxed" marker, and treating any truthy sandbox block as active
 * classified main on host.example.com as sandboxed and stripped exec from it on every
 * provisioning sweep.
 *
 * The cache is part of the contract too: it is keyed on the config file's
 * mtime, so a config write that does not move the mtime must not be picked up
 * (that is what invalidateSandboxCache exists for).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isAgentJailed } from "../../runtime/src/agents/policy/local-resource-principal.js";
import {
  invalidateSandboxCache,
  isActiveSandboxMode,
  listSandboxedAgents,
} from "../../runtime/src/agents/sandbox/sandboxed-agents.js";

let directory = "";
let configPath = "";
let previousConfigPath: string | undefined;
let previousStateDir: string | undefined;
let previousAgentFiles: string | undefined;

function writeConfig(agents: Array<Record<string, unknown>>, mtimeSeconds?: number): void {
  fs.writeFileSync(configPath, `${JSON.stringify({ agents: { list: agents } })}\n`);
  if (mtimeSeconds !== undefined) fs.utimesSync(configPath, mtimeSeconds, mtimeSeconds);
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-sandbox-flag-"));
  configPath = path.join(directory, "1p.json");
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  previousAgentFiles = process.env.PLAYER_ONE_AGENT_FILES;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.PLAYER_ONE_STATE_DIR = directory;
  invalidateSandboxCache();
});

afterEach(() => {
  for (const [name, value] of [
    ["PLAYER_ONE_CONFIG_PATH", previousConfigPath],
    ["PLAYER_ONE_STATE_DIR", previousStateDir],
    ["PLAYER_ONE_AGENT_FILES", previousAgentFiles],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  invalidateSandboxCache();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("isActiveSandboxMode", () => {
  it("refuses every non-object block", () => {
    for (const value of [undefined, null, false, 0, "", "all", 42]) {
      expect(isActiveSandboxMode(value)).toBe(false);
    }
  });

  it("treats a mode-less block as active, as legacy configs meant it to be", () => {
    expect(isActiveSandboxMode({})).toBe(true);
    expect(isActiveSandboxMode({ mode: undefined })).toBe(true);
    expect(isActiveSandboxMode({ mode: null })).toBe(true);
    // An array is `typeof "object"` with no `mode`, so it lands in the same
    // branch and counts as sandboxed. Recorded rather than "fixed": the config
    // schema rejects `sandbox: []` long before this predicate sees it, and of
    // the two ways to be wrong about a malformed block, treating it as jailed
    // is the one that does not un-jail an agent.
    expect(isActiveSandboxMode([])).toBe(true);
  });

  it("treats every recognised opt-out mode as NOT sandboxed", () => {
    for (const mode of ["off", "none", "disabled"]) {
      expect(isActiveSandboxMode({ mode })).toBe(false);
    }
  });

  it("treats an isolating mode as sandboxed", () => {
    for (const mode of ["all", "non-main", "danger-full-access", "anything-else"]) {
      expect(isActiveSandboxMode({ mode })).toBe(true);
    }
  });

  it("refuses a non-string mode rather than guessing", () => {
    for (const mode of [1, true, {}, ["all"]]) {
      expect(isActiveSandboxMode({ mode })).toBe(false);
    }
  });

  it("is case-sensitive: 'Off' is not the opt-out marker", () => {
    // Pinned as it behaves today rather than as it arguably should: the config
    // schema writes lower-case modes, and changing this is a policy decision,
    // not a move.
    expect(isActiveSandboxMode({ mode: "Off" })).toBe(true);
  });
});

describe("isAgentJailed", () => {
  it("answers false for an empty agent id without reading anything", () => {
    expect(isAgentJailed("")).toBe(false);
  });

  it("reports an agent with an active sandbox block", () => {
    writeConfig([{ id: "jailed", sandbox: { mode: "all" } }]);

    expect(isAgentJailed("jailed")).toBe(true);
  });

  it("does not report an agent that opted out with mode off", () => {
    writeConfig([
      { id: "main", sandbox: { mode: "off" } },
      { id: "jailed", sandbox: { mode: "all" } },
    ]);

    expect(isAgentJailed("main")).toBe(false);
    expect(isAgentJailed("jailed")).toBe(true);
  });

  it("does not report an agent with no sandbox block at all", () => {
    writeConfig([{ id: "worker" }]);

    expect(isAgentJailed("worker")).toBe(false);
  });

  it("does not report an unknown agent id", () => {
    writeConfig([{ id: "jailed", sandbox: { mode: "all" } }]);

    expect(isAgentJailed("ghost")).toBe(false);
  });

  it("fails closed when the config file is missing", () => {
    expect(isAgentJailed("jailed")).toBe(false);
    expect(listSandboxedAgents()).toEqual([]);
  });

  it("answers jailed when the config file cannot be parsed, so a jail check fails closed", () => {
    fs.writeFileSync(configPath, "{not json\n");

    expect(isAgentJailed("jailed")).toBe(true);
  });

  it("skips list entries whose id is not a string", () => {
    writeConfig([
      { sandbox: { mode: "all" } },
      { id: 7, sandbox: { mode: "all" } },
      { id: "jailed", sandbox: { mode: "all" } },
    ]);

    expect(listSandboxedAgents()).toEqual(["jailed"]);
  });

  it("tolerates a config with no agents list", () => {
    fs.writeFileSync(configPath, `${JSON.stringify({ agents: {} })}\n`);

    expect(listSandboxedAgents()).toEqual([]);
  });

  it("reads a file-only agent through the config composition", () => {
    // Registration lives in per-agent files in production, so the flag has to
    // see a sandbox block that never appears in 1p.json's own list.
    process.env.PLAYER_ONE_AGENT_FILES = "only";
    const agentDir = path.join(directory, "agents", "file-jailed");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "agent.json"),
      `${JSON.stringify({
        schemaVersion: 1,
        agent: { id: "file-jailed", sandbox: { mode: "all" } },
      })}\n`,
    );
    fs.writeFileSync(configPath, "{}\n");

    expect(isAgentJailed("file-jailed")).toBe(true);
  });
});

describe("listSandboxedAgents", () => {
  it("returns every sandboxed id, sorted, and nothing else", () => {
    writeConfig([
      { id: "zeta", sandbox: { mode: "all" } },
      { id: "alpha", sandbox: {} },
      { id: "main", sandbox: { mode: "off" } },
      { id: "worker" },
    ]);

    expect(listSandboxedAgents()).toEqual(["alpha", "zeta"]);
  });
});

describe("the mtime cache", () => {
  it("picks up a change that moves the config mtime", () => {
    writeConfig([{ id: "one", sandbox: { mode: "all" } }], 1_000_000);
    expect(listSandboxedAgents()).toEqual(["one"]);

    writeConfig([{ id: "two", sandbox: { mode: "all" } }], 2_000_000);
    expect(listSandboxedAgents()).toEqual(["two"]);
  });

  it("holds a cached answer while the mtime is unchanged", () => {
    writeConfig([{ id: "one", sandbox: { mode: "all" } }], 1_000_000);
    expect(listSandboxedAgents()).toEqual(["one"]);

    writeConfig([{ id: "two", sandbox: { mode: "all" } }], 1_000_000);
    expect(listSandboxedAgents()).toEqual(["one"]);
  });

  it("drops the cached answer on an explicit invalidation", () => {
    writeConfig([{ id: "one", sandbox: { mode: "all" } }], 1_000_000);
    expect(listSandboxedAgents()).toEqual(["one"]);

    writeConfig([{ id: "two", sandbox: { mode: "all" } }], 1_000_000);
    invalidateSandboxCache();

    expect(listSandboxedAgents()).toEqual(["two"]);
  });

  it("does not cache a missing config, so the first good read is seen", () => {
    expect(listSandboxedAgents()).toEqual([]);

    writeConfig([{ id: "one", sandbox: { mode: "all" } }]);

    expect(listSandboxedAgents()).toEqual(["one"]);
  });

  it("does not cache an unparseable config, so a repair is seen", () => {
    fs.writeFileSync(configPath, "{not json\n");
    fs.utimesSync(configPath, 1_000_000, 1_000_000);
    expect(listSandboxedAgents()).toEqual([]);

    writeConfig([{ id: "one", sandbox: { mode: "all" } }], 1_000_000);

    expect(listSandboxedAgents()).toEqual(["one"]);
  });
});
