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
  // The fixture deliberately models a legacy-pinned host (today's real
  // installs): the R1/D1 both-spellings test below depends on the LEGACY
  // config-path pin being the ambient one, with the Player One spelling absent.
  // This suite is tool-excluded (env-pair-authority) for exactly that reason.
  //
  // The agent-files gate is the one key that must carry the PLAYER_ONE spelling
  // here, and the asymmetry is the canon's, not an oversight. Only the three
  // PATH pairs are `resolvedByCanon` -- `canon/config-path.ts` reads those
  // through `readPlayerOneEnv`, so a legacy pin reaches them with no boot mapping.
  // Every other pair, `PLAYER_ONE_AGENT_FILES` included, reaches its read site
  // because `applyPlayerOneEnvAliases` maps it at module evaluation, and that
  // mapping is deliberately skipped under vitest so suites own their own
  // environments. A legacy-only `PLAYER_ONE_AGENT_FILES` pin is therefore read
  // by nothing here: the mode falls back to the vitest default "off", the
  // per-agent files stop composing into `agents.list`, and every update_agent
  // assertion in this file reds with `agent_not_found`. See
  // `runtime/src/config/agent-files.env-spelling.test.ts` for the pin on both
  // halves of that.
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
  writeAgent({
    id: "main",
    name: "Main",
    workspace: path.join(tempDir, "workspace-main"),
    skills: ["existing-skill"],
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
        updates: { name: "Would Conflict" },
      }),
    );

    expect(result.error).toBe("write_failed");
    expect(result.persisted).toBe(false);
    expect(result.liveApplied).toBe(false);
    expect(result.message).toContain("concurrent_config_change");
    expect(result.backup).toBeNull();
    expect(result.backupScope).toBeNull();
    expect(fs.existsSync(path.join(tempDir, "config-backups"))).toBe(false);
    expect(readAgent("main").name).toBe("Main");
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
        updates: { name: "Updated Main" },
      }),
    );

    expect(result.error).toBeUndefined();
    expect(result.diff.changes).toContainEqual({
      path: "agents.list.main.name",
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
    expect(readAgent("main").name).toBe("Updated Main");
    expect(runtime.writeConfigFile).toHaveBeenCalledTimes(1);
  });

  it("reports both global and agent paths from one mixed batch write", async () => {
    const result = parse(
      await createSiteAdminTool().execute("test", {
        action: "batch",
        ops: [
          { action: "update_agent", agentId: "main", updates: { name: "Updated Main" } },
          { action: "update_config", section: "gateway", updates: { port: 18790 } },
        ],
      }),
    );
    const paths = result.diff.changes.map((change: { path: string }) => change.path);

    expect(paths).toContain("agents.list.main.name");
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
          updates: { name: `Updated ${mode}` },
        }),
      );

      expect(result.error).toBeUndefined();
      expect(result.diff.changes).toContainEqual({
        path: "agents.list.main.name",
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
          { action: "update_agent", agentId: "main", updates: { name: "Main" } },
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
          { action: "update_agent", agentId: "main", updates: { name: "Temporary" } },
          { action: "update_agent", agentId: "main", updates: { name: "Main" } },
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
        updates: { name: "Lost Update" },
      }),
    );

    expect(result.error).toBe("write_failed");
    expect(result.persisted).toBe(true);
    expect(result.message).toContain("partial_write");
    expect(result.message).toContain("authoritative agent state");
    expect(result.message).toContain("main");
    expect(result.diff.changes.map((change: { path: string }) => change.path)).toContain("meta");
    expect(readAgent("main").name).toBe("Main");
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
        updates: { name: "Would Clobber" },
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
    expect(readAgent("main").name).toBe("Main");
  });

  it("pins the validation temp path under both spellings and restores both (R1/D1)", async () => {
    // The validator's env window pinned only the LEGACY spelling, so the
    // canon's own read fired a false [deprecated-env] notice and, on a host
    // with PLAYER_ONE_CONFIG_PATH set, the temp pin silently LOST to it and the
    // validator judged the live file instead of the candidate. Both spellings
    // now carry the temp path for the window, and both are restored after.
    const savedPlayerOne = process.env.PLAYER_ONE_CONFIG_PATH;
    delete process.env.PLAYER_ONE_CONFIG_PATH;
    try {
      let windowPlayerOne: string | undefined;
      let windowLegacy: string | undefined;
      runtime.onValidate = () => {
        windowPlayerOne = process.env.PLAYER_ONE_CONFIG_PATH;
        windowLegacy = process.env.PLAYER_ONE_CONFIG_PATH;
      };

      const result = parse(
        await createSiteAdminTool().execute("test", {
          action: "update_config",
          section: "gateway",
          updates: { port: 18790 },
        }),
      );

      expect(result.error).toBeUndefined();
      const tmpPath = `${runtime.configPath}.validate-tmp`;
      expect(windowPlayerOne).toBe(tmpPath);
      expect(windowLegacy).toBe(tmpPath);
      // Restored: the legacy spelling back to the fixture's pin, the Easy
      // spelling back to absent -- leaving it set would mask the host env.
      expect(process.env.PLAYER_ONE_CONFIG_PATH).toBe(runtime.configPath);
      expect(process.env.PLAYER_ONE_CONFIG_PATH).toBeUndefined();
    } finally {
      if (savedPlayerOne === undefined) {
        delete process.env.PLAYER_ONE_CONFIG_PATH;
      } else {
        process.env.PLAYER_ONE_CONFIG_PATH = savedPlayerOne;
      }
    }
  });

  it("returns both landed root changes and missing agent changes after a partial batch", async () => {
    runtime.mirrorAgents = false;

    const result = parse(
      await createSiteAdminTool().execute("test", {
        action: "batch",
        ops: [
          { action: "update_agent", agentId: "main", updates: { name: "Lost Update" } },
          { action: "update_config", section: "gateway", updates: { port: 18790 } },
        ],
      }),
    );
    const paths = result.diff.changes.map((change: { path: string }) => change.path);

    expect(result.error).toBe("write_failed");
    expect(result.persisted).toBe(true);
    expect(paths).toContain("gateway.port");
    expect(paths).not.toContain("agents.list.main.name");
    expect(result.message).toContain("authoritative agent state");
    expect(readAgent("main").name).toBe("Main");
  });

  it("reports an agent mirror that landed before the root write failed", async () => {
    runtime.throwBeforeRoot = true;

    const result = parse(
      await createSiteAdminTool().execute("test", {
        action: "batch",
        ops: [
          { action: "update_agent", agentId: "main", updates: { name: "Mirrored First" } },
          { action: "update_config", section: "gateway", updates: { port: 18790 } },
        ],
      }),
    );
    const paths = result.diff.changes.map((change: { path: string }) => change.path);

    expect(result.error).toBe("write_failed");
    expect(result.persisted).toBe(true);
    expect(paths).toContain("agents.list.main.name");
    expect(paths).not.toContain("gateway.port");
    expect(result.message).toContain("root config write failed");
    expect(readAgent("main").name).toBe("Mirrored First");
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
