/**
 * Agent role resolution for skill routing.
 *
 * The role picks which role-specific skills directory an agent's skills come
 * from, so a wrong answer either withholds skills an agent needs or -- the case
 * that matters -- layers main/worker skills onto a jailed agent. Sandbox wins
 * over everything else for exactly that reason, and the priority order is
 * pinned here branch by branch.
 *
 * The module keeps its own mtime cache, separate from the sandbox flag's, and
 * that separation is itself a contract: invalidating one does not invalidate
 * the other.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { invalidateSandboxCache } from "../../easyclaw/src/agents/sandbox/sandboxed-agents.js";
import {
  invalidateAgentRoleCache,
  resolveAgentSkillRole,
} from "../../easyclaw/src/agents/skills/agent-skill-role.js";

let directory = "";
let configPath = "";
let previousConfigPath: string | undefined;
let previousStateDir: string | undefined;

function writeConfig(agents: Array<Record<string, unknown>>, mtimeSeconds?: number): void {
  fs.writeFileSync(configPath, `${JSON.stringify({ agents: { list: agents } })}\n`);
  if (mtimeSeconds !== undefined) fs.utimesSync(configPath, mtimeSeconds, mtimeSeconds);
}

function invalidateAll(): void {
  invalidateAgentRoleCache();
  invalidateSandboxCache();
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-skill-role-"));
  configPath = path.join(directory, "openclaw.json");
  previousConfigPath = process.env.OPENCLAW_CONFIG_PATH;
  previousStateDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_CONFIG_PATH = configPath;
  process.env.OPENCLAW_STATE_DIR = directory;
  invalidateAll();
});

afterEach(() => {
  if (previousConfigPath === undefined) delete process.env.OPENCLAW_CONFIG_PATH;
  else process.env.OPENCLAW_CONFIG_PATH = previousConfigPath;
  if (previousStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
  else process.env.OPENCLAW_STATE_DIR = previousStateDir;
  invalidateAll();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("resolveAgentSkillRole", () => {
  it("returns null for an empty agent id", () => {
    writeConfig([{ id: "main", default: true }]);

    expect(resolveAgentSkillRole("")).toBeNull();
  });

  it("resolves the default agent as main", () => {
    writeConfig([{ id: "easy", default: true }]);

    expect(resolveAgentSkillRole("easy")).toBe("main");
  });

  it("resolves the well-known coordinator id as coordinator", () => {
    writeConfig([{ id: "coordinator" }]);

    expect(resolveAgentSkillRole("coordinator")).toBe("coordinator");
  });

  it("resolves the messaging tool profile as coordinator whatever the id", () => {
    writeConfig([{ id: "conductor", tools: { profile: "messaging" } }]);

    expect(resolveAgentSkillRole("conductor")).toBe("coordinator");
  });

  it("resolves anything else registered as a worker", () => {
    writeConfig([{ id: "scout" }]);

    expect(resolveAgentSkillRole("scout")).toBe("worker");
  });

  it("resolves an unregistered id as a worker rather than null", () => {
    // Pinned because callers branch on null only for the empty-id case: an
    // unknown id must still route to the worker skills directory.
    writeConfig([{ id: "scout" }]);

    expect(resolveAgentSkillRole("ghost")).toBe("worker");
  });

  it("resolves to worker when the config is missing", () => {
    expect(resolveAgentSkillRole("scout")).toBe("worker");
  });

  it("resolves to worker when the config cannot be parsed", () => {
    fs.writeFileSync(configPath, "{not json\n");

    expect(resolveAgentSkillRole("scout")).toBe("worker");
  });

  it("tolerates a config with no agents list", () => {
    fs.writeFileSync(configPath, `${JSON.stringify({ agents: {} })}\n`);

    expect(resolveAgentSkillRole("scout")).toBe("worker");
  });

  it("skips entries whose id is not a string", () => {
    writeConfig([{ default: true }, { id: 7, default: true }, { id: "scout" }]);

    expect(resolveAgentSkillRole("scout")).toBe("worker");
  });

  it("gives every default-marked agent the main role", () => {
    writeConfig([{ id: "one", default: true }, { id: "two", default: true }]);

    expect(resolveAgentSkillRole("one")).toBe("main");
    expect(resolveAgentSkillRole("two")).toBe("main");
  });

  it("treats a non-true default marker as not main", () => {
    writeConfig([{ id: "almost", default: "true" }]);

    expect(resolveAgentSkillRole("almost")).toBe("worker");
  });
});

describe("sandbox wins the priority order", () => {
  it("beats main", () => {
    writeConfig([{ id: "jailed", default: true, sandbox: { mode: "all" } }]);

    expect(resolveAgentSkillRole("jailed")).toBe("sandbox");
  });

  it("beats coordinator by id", () => {
    writeConfig([{ id: "coordinator", sandbox: { mode: "all" } }]);

    expect(resolveAgentSkillRole("coordinator")).toBe("sandbox");
  });

  it("beats coordinator by tool profile", () => {
    writeConfig([
      { id: "conductor", tools: { profile: "messaging" }, sandbox: { mode: "all" } },
    ]);

    expect(resolveAgentSkillRole("conductor")).toBe("sandbox");
  });

  it("does not fire for an agent that opted out with mode off", () => {
    writeConfig([{ id: "main", default: true, sandbox: { mode: "off" } }]);

    expect(resolveAgentSkillRole("main")).toBe("main");
  });
});

describe("main beats coordinator", () => {
  it("resolves an agent that is both default and coordinator-shaped as main", () => {
    writeConfig([{ id: "coordinator", default: true }]);

    expect(resolveAgentSkillRole("coordinator")).toBe("main");
  });
});

describe("the role cache", () => {
  it("picks up a change that moves the config mtime", () => {
    writeConfig([{ id: "scout" }], 1_000_000);
    expect(resolveAgentSkillRole("scout")).toBe("worker");

    writeConfig([{ id: "scout", default: true }], 2_000_000);
    expect(resolveAgentSkillRole("scout")).toBe("main");
  });

  it("holds a cached answer while the mtime is unchanged", () => {
    writeConfig([{ id: "scout" }], 1_000_000);
    expect(resolveAgentSkillRole("scout")).toBe("worker");

    writeConfig([{ id: "scout", default: true }], 1_000_000);
    expect(resolveAgentSkillRole("scout")).toBe("worker");
  });

  it("is a separate cache from the sandbox flag's", () => {
    // Two caches, two invalidations. A caller that drops only the role cache
    // still sees the previous sandbox answer, which is why the config writers
    // call both.
    writeConfig([{ id: "scout" }], 1_000_000);
    expect(resolveAgentSkillRole("scout")).toBe("worker");

    writeConfig([{ id: "scout", sandbox: { mode: "all" } }], 1_000_000);
    invalidateAgentRoleCache();
    expect(resolveAgentSkillRole("scout")).toBe("worker");

    invalidateSandboxCache();
    expect(resolveAgentSkillRole("scout")).toBe("sandbox");
  });
});
