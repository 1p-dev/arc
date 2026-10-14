/**
 * Agent role resolution for skill routing.
 *
 * The role picks which role-specific skills directory an agent's skills come
 * from, so a wrong answer either withholds skills an agent needs or -- the case
 * that matters -- layers main/worker skills onto a jailed agent. Sandbox wins
 * over everything else for exactly that reason, and the priority order is
 * pinned here branch by branch.
 *
 * The module keeps its own cache, separate from the sandbox flag's. Both are
 * keyed on `configSourceCacheKey()` -- the config file's mtime AND size, the
 * agents directory's fingerprint, and this process's config-write generation --
 * so neither can go stale while the other moves on, and neither depends on a
 * writer remembering to call an invalidator. The mtime alone was the key, and
 * a files-only agent write does not move it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { invalidateSandboxCache } from "../../runtime/src/agents/sandbox/sandboxed-agents.js";
import {
  invalidateAgentRoleCache,
  resolveAgentSkillRole,
} from "../../runtime/src/agents/skills/agent-skill-role.js";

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
  configPath = path.join(directory, "1p.json");
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.PLAYER_ONE_STATE_DIR = directory;
  invalidateAll();
});

afterEach(() => {
  if (previousConfigPath === undefined) delete process.env.PLAYER_ONE_CONFIG_PATH;
  else process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
  if (previousStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  invalidateAll();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("resolveAgentSkillRole", () => {
  it("returns null for an empty agent id", () => {
    writeConfig([{ id: "main", default: true }]);

    expect(resolveAgentSkillRole("")).toBeNull();
  });

  it("resolves the default agent as main", () => {
    writeConfig([{ id: "player-one", default: true }]);

    expect(resolveAgentSkillRole("player-one")).toBe("main");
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

  it("catches a rewrite that pins the mtime but changes the size", () => {
    // This used to be pinned the other way round -- "holds a cached answer
    // while the mtime is unchanged" -- and that staleness was the defect, not
    // the contract. A files-only agent write is precisely a change the root
    // config's mtime does not show.
    writeConfig([{ id: "scout" }], 1_000_000);
    expect(resolveAgentSkillRole("scout")).toBe("worker");

    writeConfig([{ id: "scout", default: true }], 1_000_000);
    expect(resolveAgentSkillRole("scout")).toBe("main");
  });

  it("still holds a cached answer when nothing in the key has moved", () => {
    // `default` and `defaulX` are the same length, so this rewrite lands the
    // same byte count at the same mtime: the key is identical and the cached
    // answer stands. It is the only way left to observe the cache at all,
    // which is the point -- there is no longer a shape of real config change
    // that it can miss.
    writeConfig([{ id: "scout", default: true }], 1_000_000);
    expect(resolveAgentSkillRole("scout")).toBe("main");

    writeConfig([{ id: "scout", defaulX: true }], 1_000_000);
    expect(resolveAgentSkillRole("scout")).toBe("main");
  });

  it("is a separate cache from the sandbox flag's, and neither can lag the other", () => {
    // Two caches still, but the separation is no longer observable as
    // disagreement. This needed an explicit invalidateSandboxCache() to reach
    // "sandbox": the role cache dropped, the sandbox cache did not, and
    // resolveAgentSkillRole asks the sandbox cache FIRST -- so a jailed agent
    // kept resolving to worker and drew the wrong skills tree. No production
    // caller ever made that call.
    writeConfig([{ id: "scout" }], 1_000_000);
    expect(resolveAgentSkillRole("scout")).toBe("worker");

    writeConfig([{ id: "scout", sandbox: { mode: "all" } }], 1_000_000);
    expect(resolveAgentSkillRole("scout")).toBe("sandbox");

    // Dropping one by hand leaves the other's object alone; both re-read the
    // same sources and agree.
    invalidateAgentRoleCache();
    expect(resolveAgentSkillRole("scout")).toBe("sandbox");
    invalidateSandboxCache();
    expect(resolveAgentSkillRole("scout")).toBe("sandbox");
  });
});
