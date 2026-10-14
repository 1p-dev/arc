import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetFileLockStateForTest } from "../plugin-sdk/file-lock.js";
import { agentFilesMode, stripAgentsListForDisk } from "./agent-files.js";
import {
  clearConfigCache,
  clearConfigSnapshotCache,
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshotRefreshHandler,
} from "./io.js";
import { acquireConfigLock, composeAgentsIntoConfig, mutateConfigFile, SKIP_WRITE } from "./mutate.js";
import { isConfigWriteConflictError } from "./write-transaction.js";

// A pass-through spy on the write baseline, so a case can tell whether a
// mutation paid for the validated snapshot at all.
const baselineReads = vi.hoisted(() => ({ count: 0 }));
vi.mock("./io.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./io.js")>();
  return {
    ...actual,
    readConfigFileSnapshotForWrite: (...args: Parameters<typeof actual.readConfigFileSnapshotForWrite>) => {
      baselineReads.count += 1;
      return actual.readConfigFileSnapshotForWrite(...args);
    },
  };
});

/**
 * The live-config mutation helpers at the boundary the plugin used them at: the composed view a mutator sees, the
 * disk projection, the agent-files mode table and the mutate transaction's
 * observable outcomes. The lock protocol and the single-file reader are pinned
 * in mutate.test.ts and agent-files.read-entry.test.ts.
 *
 * The collision case pins the collapse of the plugin's former compose onto the
 * runtime's (config-write audit D6): a file-only agent whose explicit agentDir
 * collides with another agent's is skipped, as the runtime skips it.
 */

let dir: string;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_AGENT_FILES"] as const;

function configPath(): string {
  return path.join(dir, "1p.json");
}

function writeAgentFile(id: string, agent: Record<string, unknown> | string): void {
  const agentDir = path.join(dir, "agents", id);
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentDir, "agent.json"),
    typeof agent === "string" ? agent : JSON.stringify({ schemaVersion: 1, agent }),
  );
}

function resetConfigRuntime(): void {
  setRuntimeConfigSnapshotRefreshHandler(null);
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  clearConfigSnapshotCache();
}

beforeEach(() => {
  resetConfigRuntime();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "config-write-compose-"));
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
  }
  process.env.PLAYER_ONE_STATE_DIR = dir;
  delete process.env.PLAYER_ONE_CONFIG_PATH;
  process.env.PLAYER_ONE_AGENT_FILES = "only";
  fs.writeFileSync(configPath(), "{}\n", "utf-8");
  baselineReads.count = 0;
});

afterEach(async () => {
  await resetFileLockStateForTest();
  resetConfigRuntime();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("agentFilesMode", () => {
  it("reads the override table; unset means files-only outside a test process", () => {
    const savedVitest = process.env.VITEST;
    try {
      for (const raw of ["only", "files-only", " ONLY "]) {
        process.env.PLAYER_ONE_AGENT_FILES = raw;
        expect(agentFilesMode()).toBe("only");
      }
      for (const raw of ["1", "true", "yes", "on"]) {
        process.env.PLAYER_ONE_AGENT_FILES = raw;
        expect(agentFilesMode()).toBe("dual");
      }
      for (const raw of ["0", "false", "no", "off"]) {
        process.env.PLAYER_ONE_AGENT_FILES = raw;
        expect(agentFilesMode()).toBe("off");
      }
      delete process.env.PLAYER_ONE_AGENT_FILES;
      process.env.VITEST = "true";
      expect(agentFilesMode()).toBe("off");
      delete process.env.VITEST;
      expect(agentFilesMode()).toBe("only");
    } finally {
      if (savedVitest === undefined) {
        delete process.env.VITEST;
      } else {
        process.env.VITEST = savedVitest;
      }
    }
  });
});

describe("composeAgentsIntoConfig", () => {
  it("passes a null or undefined config straight through", () => {
    expect(composeAgentsIntoConfig(null)).toBeNull();
    expect(composeAgentsIntoConfig(undefined as unknown as null)).toBeUndefined();
  });

  it("returns the same reference when the gate is off or no files exist", () => {
    const cfg = { agents: { list: [{ id: "main" }] } };
    process.env.PLAYER_ONE_AGENT_FILES = "off";
    writeAgentFile("scout", { id: "scout" });
    expect(composeAgentsIntoConfig(cfg)).toBe(cfg);

    process.env.PLAYER_ONE_AGENT_FILES = "only";
    fs.rmSync(path.join(dir, "agents"), { recursive: true, force: true });
    expect(composeAgentsIntoConfig(cfg)).toBe(cfg);
  });

  it("file wins by id in place, array order preserved; file-only agents append sorted by id", () => {
    writeAgentFile("main", { id: "main", name: "Main from file" });
    writeAgentFile("zed", { id: "zed" });
    writeAgentFile("alpha", { id: "alpha" });
    const cfg = {
      agents: {
        list: [
          { id: "scout", name: "Scout" },
          { id: "main", name: "Main" },
        ],
      },
    };
    const composed = composeAgentsIntoConfig(cfg);
    expect(composed).not.toBe(cfg);
    expect(composed.agents.list.map((entry: { id: string }) => entry.id)).toEqual(["scout", "main", "alpha", "zed"]);
    expect(composed.agents.list[1]).toMatchObject({ id: "main", name: "Main from file" });
    // The input is not mutated.
    expect(cfg.agents.list.map((entry) => entry.id)).toEqual(["scout", "main"]);
  });

  it("skips invalid files (bad JSON, id/dir mismatch, schema failure) and composes the rest", () => {
    writeAgentFile("broken", "{not json");
    writeAgentFile("scout", { id: "researcher" });
    writeAgentFile("invalid", { id: "invalid", unsupported: true });
    writeAgentFile("good", { id: "good" });
    const composed = composeAgentsIntoConfig({ agents: { list: [] } });
    expect(composed.agents.list.map((entry: { id: string }) => entry.id)).toEqual(["good"]);
  });

  it("composes onto a config with no agents key at all", () => {
    writeAgentFile("good", { id: "good" });
    const composed = composeAgentsIntoConfig({ gateway: { port: 1 } } as Record<string, any>);
    expect(composed.agents.list.map((entry: { id: string }) => entry.id)).toEqual(["good"]);
    expect(composed.gateway).toEqual({ port: 1 });
  });

  it("skips a file-only agent whose explicit agentDir collides with another agent's", () => {
    writeAgentFile("clone", { id: "clone", agentDir: path.join(dir, "agents", "main") });
    const composed = composeAgentsIntoConfig({
      agents: { list: [{ id: "main", agentDir: path.join(dir, "agents", "main") }] },
    });
    expect(composed.agents.list.map((entry: { id: string }) => entry.id)).toEqual(["main"]);
  });
});

describe("stripAgentsListForDisk", () => {
  it("removes only the list in files-only mode, keeping the other agents keys", () => {
    const cfg = {
      agents: { list: [{ id: "main" }], defaults: { model: "x" } },
      gateway: { port: 1 },
    } as any;
    const stripped = stripAgentsListForDisk(cfg);
    expect(stripped).toEqual({ agents: { defaults: { model: "x" } }, gateway: { port: 1 } });
    expect(cfg.agents.list).toHaveLength(1);
  });

  it("is the same reference outside files-only mode or without a list", () => {
    const cfg = { agents: { list: [{ id: "main" }] } } as any;
    process.env.PLAYER_ONE_AGENT_FILES = "dual";
    expect(stripAgentsListForDisk(cfg)).toBe(cfg);
    process.env.PLAYER_ONE_AGENT_FILES = "only";
    const noList = { agents: { defaults: {} } } as any;
    expect(stripAgentsListForDisk(noList)).toBe(noList);
  });
});

describe("mutateConfigFile", () => {
  it("shows the mutator the file-backed agents and persists the change without an agents.list on disk", async () => {
    writeAgentFile("scout", { id: "scout", name: "Scout" });
    const seen: string[] = [];
    const result = await mutateConfigFile((config) => {
      seen.push(...config.agents.list.map((entry: { id: string }) => entry.id));
      config.gateway = { ...config.gateway, port: 18790 };
      return "changed";
    });
    expect(result).toBe("changed");
    expect(seen).toEqual(["scout"]);
    const onDisk = JSON.parse(fs.readFileSync(configPath(), "utf-8"));
    expect(onDisk.gateway).toEqual({ port: 18790 });
    expect(onDisk.agents?.list).toBeUndefined();
    const agentFile = JSON.parse(fs.readFileSync(path.join(dir, "agents", "scout", "agent.json"), "utf-8"));
    expect(agentFile.agent).toMatchObject({ id: "scout", name: "Scout" });
  });

  // The wiring pin for #663's guard. `stageAgentEntryFileChanges` only replaces
  // an entry whole -- and so only lets a writer DELETE a key -- when the
  // candidate roster covers every file-backed agent. Every in-tree writer that
  // legitimately shrinks an entry runs through this helper: the boot sweep's
  // `stripUnknownAgentKeys` and `canonicaliseEngramAgentEntry`
  // (agents/registry/provision.ts), and the Model Router's
  // `cleanup-legacy-model-keys`. `mutateConfigFile` composes before calling the
  // mutator, so its roster covers by construction -- but that is the whole
  // defence of the guard, and it is worth proving rather than asserting. A
  // resurrected unknown key fails AgentEntrySchema.strict() and drops the entire
  // boot sweep, so this failing silently would be expensive.
  it("lets a mutator DELETE a key from an agent entry, with a bystander agent on disk", async () => {
    writeAgentFile("scout", { id: "scout", name: "Scout", model: "legacy/model" });
    // Written in the exact form the stage serialises, so a byte comparison
    // means "not written" rather than "written back identically reformatted"
    // (this fixture's helper emits compact JSON, which every config write
    // canonicalises through the upsert mirror).
    const bystanderPath = path.join(dir, "agents", "bystander", "agent.json");
    fs.mkdirSync(path.dirname(bystanderPath), { recursive: true });
    fs.writeFileSync(
      bystanderPath,
      `${JSON.stringify({ schemaVersion: 1, agent: { id: "bystander", name: "Bystander" } }, null, 2)}\n`,
      "utf-8",
    );
    const bystanderBefore = fs.readFileSync(bystanderPath, "utf-8");

    await mutateConfigFile((config) => {
      for (const entry of config.agents.list as Record<string, unknown>[]) {
        if (entry.id === "scout") {
          delete entry.model;
        }
      }
      return "stripped";
    });

    const scout = JSON.parse(fs.readFileSync(path.join(dir, "agents", "scout", "agent.json"), "utf-8")).agent;
    expect(scout.model).toBeUndefined();
    expect(Object.keys(scout).toSorted()).toEqual(["id", "name"]);
    // The agent the mutator never touched is untouched -- the control that the
    // authoritative path is not simply rewriting everything.
    expect(fs.readFileSync(bystanderPath, "utf-8")).toBe(bystanderBefore);
  });

  it("SKIP_WRITE leaves the file byte-identical and returns SKIP_WRITE", async () => {
    const before = fs.readFileSync(configPath(), "utf-8");
    const beforeStat = fs.statSync(configPath(), { bigint: true });
    const result = await mutateConfigFile((config) => {
      config.gateway = { port: 1 };
      return SKIP_WRITE;
    });
    expect(result).toBe(SKIP_WRITE);
    expect(fs.readFileSync(configPath(), "utf-8")).toBe(before);
    expect(fs.statSync(configPath(), { bigint: true }).mtimeNs).toBe(beforeStat.mtimeNs);
  });

  it("a throwing mutator writes nothing and releases the lock", async () => {
    const before = fs.readFileSync(configPath(), "utf-8");
    await expect(
      mutateConfigFile(() => {
        throw new Error("mutator exploded");
      }),
    ).rejects.toThrow(/mutator exploded/);
    expect(fs.readFileSync(configPath(), "utf-8")).toBe(before);
    const release = await acquireConfigLock(500, "after-throw");
    await release();
  });

  it("a mutator that skips never reads the validated write baseline; one that writes reads it once", async () => {
    // The baseline is the full validated snapshot. It was read before the
    // mutator on every call, so each boot writer that found nothing to do
    // paid for a validation it never used, under the lock (#878's boot).
    await mutateConfigFile(() => SKIP_WRITE);
    expect(baselineReads.count).toBe(0);

    await mutateConfigFile((config) => {
      config.gateway = { port: 3 };
      return "written";
    });
    expect(baselineReads.count).toBe(1);
    expect(JSON.parse(fs.readFileSync(configPath(), "utf-8")).gateway).toEqual({ port: 3 });
  });

  it("refuses the write when the file changed outside the lock after the mutator read it", async () => {
    // The baseline is now read after the mutator, so it must still describe
    // the bytes the mutator saw; an out-of-lock edit in between is refused as
    // the write refuses one made after the baseline, and the edit survives.
    const outsideEdit = `${JSON.stringify({ gateway: { port: 4444 } })}\n`;
    const outcome = mutateConfigFile((config) => {
      fs.writeFileSync(configPath(), outsideEdit, "utf-8");
      config.gateway = { port: 5 };
      return "written";
    });
    await expect(outcome).rejects.toSatisfy(isConfigWriteConflictError);
    expect(fs.readFileSync(configPath(), "utf-8")).toBe(outsideEdit);
  });

  it("nothingToWrite answers on an unlocked read: true skips without the lock or the mutator", async () => {
    writeAgentFile("scout", { id: "scout", name: "Scout" });
    // Another writer holds the lock for the whole case. The pre-check must not
    // queue behind it, which is the point: at boot every acquisition waits.
    const held = await acquireConfigLock(1000, "holder");
    try {
      const seen: string[] = [];
      const mutator = vi.fn(() => "written");
      const result = await mutateConfigFile(mutator, {
        label: "precheck-pin",
        lockTimeoutMs: 50,
        nothingToWrite: (config) => {
          seen.push(...config.agents.list.map((entry: { id: string }) => entry.id));
          return true;
        },
      });
      expect(result).toBe(SKIP_WRITE);
      expect(mutator).not.toHaveBeenCalled();
      // The same composed view the mutator would have had.
      expect(seen).toEqual(["scout"]);
    } finally {
      await held();
    }
    expect(baselineReads.count).toBe(0);
  });

  it("nothingToWrite false, or a pre-check that fails, takes the locked path and the mutator decides", async () => {
    const decided = await mutateConfigFile(
      (config) => {
        config.gateway = { port: 6 };
        return "written";
      },
      { nothingToWrite: () => false },
    );
    expect(decided).toBe("written");
    expect(JSON.parse(fs.readFileSync(configPath(), "utf-8")).gateway).toEqual({ port: 6 });

    // A pre-check that throws is "ask under the lock", never a skip.
    const afterThrow = await mutateConfigFile(() => SKIP_WRITE, {
      nothingToWrite: () => {
        throw new Error("predicate exploded");
      },
    });
    expect(afterThrow).toBe(SKIP_WRITE);
    const control = await mutateConfigFile(
      (config) => {
        config.gateway = { port: 7 };
        return "written";
      },
      {
        nothingToWrite: () => {
          throw new Error("predicate exploded");
        },
      },
    );
    expect(control).toBe("written");
    expect(JSON.parse(fs.readFileSync(configPath(), "utf-8")).gateway).toEqual({ port: 7 });
  });

  it("threads the label into the lock and passes the mutator's value through unchanged", async () => {
    const marker = { nested: [1, 2, 3] };
    const result = await mutateConfigFile(
      (config) => {
        config.gateway = { port: 2 };
        return marker;
      },
      { label: "compose-pin", lockTimeoutMs: 1000 },
    );
    expect(result).toBe(marker);
    expect(JSON.parse(fs.readFileSync(configPath(), "utf-8")).gateway).toEqual({ port: 2 });
  });
});
