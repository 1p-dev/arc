import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({
  configPath: "",
  stateDir: "",
  mirrorAgents: true,
  persistRoot: true,
  throwAfterWrite: false,
  throwBeforeRoot: false,
  onValidate: undefined as undefined | (() => void),
  configWriteLease: Object.freeze({ fixture: "site-admin-config-write-lease" }),
  acquireConfigLock: vi.fn(),
  releaseConfigLock: undefined as undefined | ReturnType<typeof vi.fn>,
  writeConfigFile:
    vi.fn<(config: Record<string, any>, options?: Record<string, unknown>) => Promise<void>>(),
}));

// The doubles name the modules the code IMPORTS. site_admin is a runtime module
// now: it takes the lock from `config/mutate.js` and reaches the reader and the
// writer through dynamic imports of `config/io.js`. Doubles of the old
// `player-one-config` and `config-runtime` seams are inert against it, and the suite
// would pass or fail for reasons unrelated to what it is testing.
vi.mock("../../runtime/src/config/mutate.js", async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  return {
    ...original,
    acquireConfigLock: runtime.acquireConfigLock,
  };
});

vi.mock("../../runtime/src/config/io.js", async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  return {
    ...original,
    readConfigFileSnapshotForWrite: vi.fn(async () => {
      const onValidate = runtime.onValidate;
      runtime.onValidate = undefined;
      onValidate?.();
      return { snapshot: { valid: true, issues: [] } };
    }),
    writeConfigFile: runtime.writeConfigFile,
  };
});

import { createSiteAdminTool } from "../../runtime/src/agents/tools/site-admin.js";
import { readAgentCardName } from "../../runtime/src/flowdown/runtime/agent-card-names.js";
import { ensureAgentCard } from "../../runtime/src/flowdown/runtime/agent-card.js";
import {
  closeOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";

let tempDir: string;
const savedEnv: Record<string, string | undefined> = {};

function writeAgent(agent: Record<string, any>): void {
  const dir = path.join(tempDir, "agents", agent.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "agent.json"),
    `${JSON.stringify({ schemaVersion: 1, agent }, null, 2)}\n`,
  );
}

function readAgent(agentId: string): Record<string, any> {
  return JSON.parse(fs.readFileSync(path.join(tempDir, "agents", agentId, "agent.json"), "utf-8"))
    .agent;
}

function parse(result: { content: Array<{ type: string; text?: string }> }): any {
  return JSON.parse(result.content[0]?.text ?? "{}");
}

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "site-admin-result-"));
  // The agent-files gate must be pinned here: under vitest its default is
  // "off", the per-agent files stop composing into `agents.list`, and every
  // update_agent assertion in this file reds with `agent_not_found`.
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_AGENT_FILES"]) {
    savedEnv[key] = process.env[key];
  }
  process.env.PLAYER_ONE_STATE_DIR = tempDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(tempDir, "1p.json");
  process.env.PLAYER_ONE_AGENT_FILES = "only";
  runtime.configPath = process.env.PLAYER_ONE_CONFIG_PATH;
  runtime.stateDir = tempDir;
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.PLAYER_ONE_AGENT_FILES = "only";
  fs.rmSync(tempDir, { recursive: true, force: true });
  fs.mkdirSync(tempDir, { recursive: true });
  fs.writeFileSync(
    runtime.configPath,
    `${JSON.stringify({ agents: { defaultAgentId: "main" }, gateway: { port: 18789 } }, null, 2)}\n`,
  );
  // The field these write paths are exercised on is the theme, a registration
  // field: an agent's name lives on its contact card, not here (2026-10-27).
  writeAgent({
    id: "main",
    workspace: path.join(tempDir, "workspace-main"),
    skills: ["existing-skill"],
    identity: { theme: "Main" },
  });
  runtime.mirrorAgents = true;
  runtime.persistRoot = true;
  runtime.throwAfterWrite = false;
  runtime.throwBeforeRoot = false;
  runtime.onValidate = undefined;
  runtime.acquireConfigLock.mockReset();
  const release = Object.assign(
    vi.fn(async () => {}),
    {
      lease: runtime.configWriteLease,
    },
  );
  runtime.releaseConfigLock = release;
  runtime.acquireConfigLock.mockResolvedValue(release);
  runtime.writeConfigFile.mockReset();
  runtime.writeConfigFile.mockImplementation(async (config) => {
    if (runtime.mirrorAgents && process.env.PLAYER_ONE_AGENT_FILES !== "0") {
      for (const agent of config.agents?.list ?? []) writeAgent(agent);
    }
    if (runtime.throwBeforeRoot) {
      throw new Error("root config write failed");
    }
    if (runtime.persistRoot) {
      const root = structuredClone(config);
      if (root.agents && process.env.PLAYER_ONE_AGENT_FILES === "only") {
        delete root.agents.list;
      }
      root.meta = {
        ...root.meta,
        lastTouchedVersion: "test-version",
        lastTouchedAt: new Date().toISOString(),
      };
      fs.writeFileSync(runtime.configPath, `${JSON.stringify(root, null, 2)}\n`);
    }
    if (runtime.throwAfterWrite) {
      throw new Error("runtime snapshot refresh failed");
    }
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("site_admin persisted write results", () => {
  it("forwards the acquired lease into the core writer without self-deadlocking", async () => {
    const result = parse(
      await createSiteAdminTool().execute("test", {
        action: "update_config",
        section: "gateway",
        updates: { port: 18790 },
      }),
    );

    expect(result.error).toBeUndefined();
    expect(runtime.acquireConfigLock).toHaveBeenCalledWith(5000, "site-admin");
    expect(runtime.writeConfigFile).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ configWriteLease: runtime.configWriteLease }),
    );
    expect(runtime.releaseConfigLock).toHaveBeenCalledTimes(1);
  });

  it("maps a central conflict without backup, mirror, or success output", async () => {
    const conflict = Object.assign(
      new Error("Config changed during write acquisition; reload and retry."),
      {
        name: "ConfigWriteConflictError",
        code: "CONFIG_WRITE_CONFLICT",
        persisted: false,
      },
    );
    runtime.writeConfigFile.mockRejectedValueOnce(conflict);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = parse(
      await createSiteAdminTool().execute("test", {
        action: "update_agent",
        agentId: "main",
        updates: { "identity.theme": "Would Conflict" },
      }),
    );

    expect(result.error).toBe("write_failed");
    expect(result.persisted).toBe(false);
    expect(result.liveApplied).toBe(false);
    expect(result.message).toContain("concurrent_config_change");
    expect(result.backup).toBeNull();
    expect(result.backupScope).toBeNull();
    expect(fs.existsSync(path.join(tempDir, "config-backups"))).toBe(false);
    expect(readAgent("main").identity?.theme).toBe("Main");
    expect(log.mock.calls.flat().join(" ")).not.toContain("[site_admin] config written");
    expect(runtime.releaseConfigLock).toHaveBeenCalledTimes(1);
  });

  it("reports a persisted outer-lock release failure instead of returning success", async () => {
    const persistedReleaseFailure = Object.assign(
      new Error("config was persisted but the outer write lease was compromised"),
      {
        name: "ConfigRuntimeRefreshError",
        code: "CONFIG_RUNTIME_REFRESH_FAILED",
        persisted: true,
      },
    );
    runtime.releaseConfigLock?.mockRejectedValueOnce(persistedReleaseFailure);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = parse(
      await createSiteAdminTool().execute("test", {
        action: "update_config",
        section: "gateway",
        updates: { port: 18790 },
      }),
    );

    expect(result.error).toBe("write_failed");
    expect(result.persisted).toBe(true);
    expect(result.message).toMatch(/persisted|written/iu);
    expect(result.message).not.toContain("ECOMPROMISED");
    expect(JSON.parse(fs.readFileSync(runtime.configPath, "utf-8"))).toMatchObject({
      gateway: { port: 18790 },
    });
    expect(log.mock.calls.flat().join(" ")).not.toContain("[site_admin] config written");
  });

  it("reports an agent-only files write with its exact persisted path", async () => {
    const result = parse(
      await createSiteAdminTool().execute("test", {
        action: "update_agent",
        agentId: "main",
        updates: { "identity.theme": "Updated Main" },
      }),
    );

    expect(result.error).toBeUndefined();
    expect(result.diff.changes).toContainEqual({
      path: "agents.list.main.identity.theme",
      kind: "changed",
      before: "Main",
      after: "Updated Main",
    });
    expect(result.agentDiff.changeCount).toBe(1);
    expect(result.configDiff.changes).toContainEqual(
      expect.objectContaining({
        path: "meta",
        kind: "added",
      }),
    );
    expect(result.backupScope).toBe("1p.json");
    expect(result.message).not.toContain("no changes");
    expect(readAgent("main").identity?.theme).toBe("Updated Main");
    expect(runtime.writeConfigFile).toHaveBeenCalledTimes(1);
  });

  it("reports both global and agent paths from one mixed batch write", async () => {
    const result = parse(
      await createSiteAdminTool().execute("test", {
        action: "batch",
        ops: [
          { action: "update_agent", agentId: "main", updates: { "identity.theme": "Updated Main" } },
          { action: "update_config", section: "gateway", updates: { port: 18790 } },
        ],
      }),
    );
    const paths = result.diff.changes.map((change: { path: string }) => change.path);

    expect(paths).toContain("agents.list.main.identity.theme");
    expect(paths).toContain("gateway.port");
    expect(result.message).not.toContain("no changes");
    expect(runtime.writeConfigFile).toHaveBeenCalledTimes(1);
  });

  for (const mode of ["0", "1"] as const) {
    it(`reports an exact agent path in ${mode === "0" ? "legacy" : "dual"} storage mode`, async () => {
      process.env.PLAYER_ONE_AGENT_FILES = mode;
      const root = JSON.parse(fs.readFileSync(runtime.configPath, "utf-8"));
      root.agents.list = [readAgent("main")];
      fs.writeFileSync(runtime.configPath, `${JSON.stringify(root, null, 2)}\n`);

      const result = parse(
        await createSiteAdminTool().execute("test", {
          action: "update_agent",
          agentId: "main",
          updates: { "identity.theme": `Updated ${mode}` },
        }),
      );

      expect(result.error).toBeUndefined();
      expect(result.diff.changes).toContainEqual({
        path: "agents.list.main.identity.theme",
        kind: "changed",
        before: "Main",
        after: `Updated ${mode}`,
      });
      expect(result.agentDiff.changeCount).toBe(1);
      expect(result.message).not.toContain("no changes");
    });
  }

  it("does not write or back up equal structured values", async () => {
    const result = parse(
      await createSiteAdminTool().execute("test", {
        action: "update_agent",
        agentId: "main",
        updates: { skills: ["existing-skill"] },
      }),
    );

    expect(result.changed).toEqual([]);
    expect(result.message).toContain("No changes needed");
    expect(runtime.writeConfigFile).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(tempDir, "config-backups"))).toBe(false);
  });

  it("skips an all-no-op batch without writing or notifying success", async () => {
    const result = parse(
      await createSiteAdminTool().execute("test", {
        action: "batch",
        ops: [
          { action: "update_agent", agentId: "main", updates: { "identity.theme": "Main" } },
          { action: "update_config", section: "gateway", updates: { port: 18789 } },
        ],
      }),
    );

    expect(result.diff.changeCount).toBe(0);
    expect(result.message).toContain("No changes needed");
    expect(runtime.writeConfigFile).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(tempDir, "config-backups"))).toBe(false);
  });

  it("skips a batch whose operations cancel out to the original state", async () => {
    const result = parse(
      await createSiteAdminTool().execute("test", {
        action: "batch",
        ops: [
          { action: "update_agent", agentId: "main", updates: { "identity.theme": "Temporary" } },
          { action: "update_agent", agentId: "main", updates: { "identity.theme": "Main" } },
        ],
      }),
    );

    expect(result.diff.changeCount).toBe(0);
    expect(result.message).toContain("No changes needed");
    expect(runtime.writeConfigFile).not.toHaveBeenCalled();
  });

  it("fails closed when the best-effort agent mirror did not persist", async () => {
    runtime.mirrorAgents = false;

    const result = parse(
      await createSiteAdminTool().execute("test", {
        action: "update_agent",
        agentId: "main",
        updates: { "identity.theme": "Lost Update" },
      }),
    );

    expect(result.error).toBe("write_failed");
    expect(result.persisted).toBe(true);
    expect(result.message).toContain("partial_write");
    expect(result.message).toContain("authoritative agent state");
    expect(result.message).toContain("main");
    expect(result.diff.changes.map((change: { path: string }) => change.path)).toContain("meta");
    expect(readAgent("main").identity?.theme).toBe("Main");
  });

  it("fails closed when the root config did not persist", async () => {
    runtime.persistRoot = false;

    const result = parse(
      await createSiteAdminTool().execute("test", {
        action: "update_config",
        section: "gateway",
        updates: { port: 18790 },
      }),
    );

    expect(result.error).toBe("write_failed");
    expect(result.persisted).toBe(false);
    expect(result.message).toContain("write_failed_without_persistence");
    expect(result.message).toContain("gateway.port");
    expect(result.diff.changeCount).toBe(0);
  });

  it("returns the actual diff when persistence succeeds but live refresh fails", async () => {
    runtime.throwAfterWrite = true;

    const result = parse(
      await createSiteAdminTool().execute("test", {
        action: "update_config",
        section: "gateway",
        updates: { port: 18790 },
      }),
    );

    expect(result.error).toBe("write_failed");
    expect(result.persisted).toBe(true);
    expect(result.liveApplied).toBe(false);
    expect(result.diff.changes).toContainEqual({
      path: "gateway.port",
      kind: "changed",
      before: 18789,
      after: 18790,
    });
    expect(result.message).toContain("partial_write");
    expect(result.message).toContain("runtime snapshot refresh failed");
  });

  it("refuses to overwrite a concurrent config change and returns its diff", async () => {
    runtime.onValidate = () => {
      const root = JSON.parse(fs.readFileSync(runtime.configPath, "utf-8"));
      root.gateway.port = 18791;
      fs.writeFileSync(runtime.configPath, `${JSON.stringify(root, null, 2)}\n`);
    };

    const result = parse(
      await createSiteAdminTool().execute("test", {
        action: "update_agent",
        agentId: "main",
        updates: { "identity.theme": "Would Clobber" },
      }),
    );

    expect(result.error).toBe("write_failed");
    expect(result.persisted).toBe(false);
    expect(result.message).toContain("concurrent_config_change");
    expect(result.diff.changes).toContainEqual({
      path: "gateway.port",
      kind: "changed",
      before: 18789,
      after: 18791,
    });
    expect(runtime.writeConfigFile).not.toHaveBeenCalled();
    expect(readAgent("main").identity?.theme).toBe("Main");
  });

  it("pins the validation temp path and restores it", async () => {
    // A temp pin that lost to the host's config path would have the validator
    // judge the live file instead of the candidate.
    let windowConfigPath: string | undefined;
    runtime.onValidate = () => {
      windowConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    };

    const result = parse(
      await createSiteAdminTool().execute("test", {
        action: "update_config",
        section: "gateway",
        updates: { port: 18790 },
      }),
    );

    expect(result.error).toBeUndefined();
    expect(windowConfigPath).toBe(`${runtime.configPath}.validate-tmp`);
    expect(process.env.PLAYER_ONE_CONFIG_PATH).toBe(runtime.configPath);
  });

  it("returns both landed root changes and missing agent changes after a partial batch", async () => {
    runtime.mirrorAgents = false;

    const result = parse(
      await createSiteAdminTool().execute("test", {
        action: "batch",
        ops: [
          { action: "update_agent", agentId: "main", updates: { "identity.theme": "Lost Update" } },
          { action: "update_config", section: "gateway", updates: { port: 18790 } },
        ],
      }),
    );
    const paths = result.diff.changes.map((change: { path: string }) => change.path);

    expect(result.error).toBe("write_failed");
    expect(result.persisted).toBe(true);
    expect(paths).toContain("gateway.port");
    expect(paths).not.toContain("agents.list.main.identity.theme");
    expect(result.message).toContain("authoritative agent state");
    expect(readAgent("main").identity?.theme).toBe("Main");
  });

  it("reports an agent mirror that landed before the root write failed", async () => {
    runtime.throwBeforeRoot = true;

    const result = parse(
      await createSiteAdminTool().execute("test", {
        action: "batch",
        ops: [
          { action: "update_agent", agentId: "main", updates: { "identity.theme": "Mirrored First" } },
          { action: "update_config", section: "gateway", updates: { port: 18790 } },
        ],
      }),
    );
    const paths = result.diff.changes.map((change: { path: string }) => change.path);

    expect(result.error).toBe("write_failed");
    expect(result.persisted).toBe(true);
    expect(paths).toContain("agents.list.main.identity.theme");
    expect(paths).not.toContain("gateway.port");
    expect(result.message).toContain("root config write failed");
    expect(readAgent("main").identity?.theme).toBe("Mirrored First");
  });

  it("surfaces a physical root shrink even when agent data masks it in the combined size", async () => {
    fs.writeFileSync(
      runtime.configPath,
      `${JSON.stringify(
        {
          agents: { defaultAgentId: "main" },
          env: { vars: { LARGE_VALUE: "x".repeat(3000) } },
        },
        null,
        2,
      )}\n`,
    );
    writeAgent({
      ...readAgent("main"),
      skills: Array.from({ length: 1000 }, (_, index) => `large-skill-${index}`),
    });

    const result = parse(
      await createSiteAdminTool().execute("test", {
        action: "update_config",
        section: "env",
        updates: { vars: { LARGE_VALUE: "x" } },
        replace: true,
      }),
    );

    expect(result.configDiff.suspiciousShrink).toBe(true);
    expect(result.diff.suspiciousShrink).toBe(false);
    expect(result.message).toContain("1p.json size dropped");
    expect(result.message).toContain("possible data loss");
  });
});

// An agent's name lives on its contact card (operator ruling, 2026-10-27):
// update_agent's `name` renames the card after the write, and never lands in
// the registration.
describe("site_admin renames an agent on its contact card", () => {
  beforeEach(() => {
    setOrchestrationDbPathForTests(":memory:");
    ensureAgentCard({ agentId: "main", name: "Main" });
  });

  afterEach(() => {
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
  });

  it("renames the card, writes no name into the registration, and says it applied live", async () => {
    const result = parse(
      await createSiteAdminTool().execute("test", {
        action: "update_agent",
        agentId: "main",
        updates: { name: "Tester" },
      }),
    );

    expect(result.changed).toEqual(["name"]);
    expect(result.message).toContain("Applied live");
    expect(readAgentCardName("main")?.name).toBe("Tester");
    expect(readAgent("main")).not.toHaveProperty("name");
    expect(readAgent("main").identity).not.toHaveProperty("name");
  });

  it("reads identity.name as the older spelling of name", async () => {
    await createSiteAdminTool().execute("test", {
      action: "update_agent",
      agentId: "main",
      updates: { "identity.name": "Tester", "identity.emoji": "🦊" },
    });

    expect(readAgentCardName("main")?.name).toBe("Tester");
    // The emoji is the card's too (2026-10-27); only the theme stays here.
    expect(readAgentCardName("main")?.emoji).toBe("🦊");
    expect(readAgent("main").identity).toEqual({ theme: "Main" });
  });

  it("refuses an emoji that is not one emoji before anything is written", async () => {
    for (const emoji of ["🦊 and more", "\u202E🦊", "🦊🦊"]) {
      const result = parse(
        await createSiteAdminTool().execute("test", {
          action: "update_agent",
          agentId: "main",
          updates: { name: "Renamed", "identity.emoji": emoji },
        }),
      );
      expect(result.error, emoji).toBe("invalid_emoji");
    }
    expect(readAgentCardName("main")).toMatchObject({ name: "Main" });
    expect(readAgentCardName("main")?.emoji).toBeUndefined();
  });

  it("puts identity.avatar on the card, re-encoded, from a file in the agent's workspace", async () => {
    const workspace = path.join(tempDir, "workspace-main");
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(
      path.join(workspace, "face.png"),
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      ),
    );

    const result = parse(
      await createSiteAdminTool().execute("test", {
        action: "update_agent",
        agentId: "main",
        updates: { "identity.avatar": "face.png" },
      }),
    );

    expect(result.changed).toEqual(["identity.avatar"]);
    expect(readAgentCardName("main")?.avatarRef).toMatch(/^\/__avatars__\/shared\/contact-/);
    expect(readAgent("main").identity).toEqual({ theme: "Main" });
  });

  it("refuses identity.avatar outside the workspace, or a link out of it, and writes nothing", async () => {
    const workspace = path.join(tempDir, "workspace-main");
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(tempDir, "secret.png"), "not for the card");
    fs.symlinkSync(path.join(tempDir, "secret.png"), path.join(workspace, "linked.png"));
    for (const avatar of ["../secret.png", path.join(tempDir, "secret.png"), "linked.png", "https://example.com/a.png"]) {
      const result = parse(
        await createSiteAdminTool().execute("test", {
          action: "update_agent",
          agentId: "main",
          updates: { name: "Renamed", "identity.avatar": avatar },
        }),
      );
      expect(result.error, avatar).toBe("invalid_avatar");
    }
    expect(readAgentCardName("main")).toMatchObject({ name: "Main" });
    expect(readAgentCardName("main")?.avatarRef).toBeUndefined();
  });

  it("takes the last rename in a batch, so renaming and renaming back changes nothing", async () => {
    const back = parse(
      await createSiteAdminTool().execute("test", {
        action: "batch",
        ops: [
          { action: "update_agent", agentId: "main", updates: { name: "Temporary" } },
          { action: "update_agent", agentId: "main", updates: { name: "Main" } },
        ],
      }),
    );
    expect(back.message).toContain("No changes needed");
    expect(readAgentCardName("main")?.name).toBe("Main");

    await createSiteAdminTool().execute("test", {
      action: "batch",
      ops: [
        { action: "update_agent", agentId: "main", updates: { name: "First" } },
        { action: "update_agent", agentId: "main", updates: { name: "Second" } },
      ],
    });
    expect(readAgentCardName("main")?.name).toBe("Second");
  });
});
