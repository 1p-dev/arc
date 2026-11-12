import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENTS_BACKUP_BASENAME,
  AGENTS_BACKUP_PENDING_BASENAME,
  migrateAgentsListToFiles,
} from "./agent-files-migrate.js";
import {
  AGENT_FILE_SCHEMA_VERSION,
  agentFilePath,
  agentFilesEnabled,
  agentFilesMode,
  clearAgentDeletionTombstone,
  hasAgentDeletionTombstone,
  writeAgentDeletionTombstone,
  agentsDirFingerprint,
  composeAgentsListFromFiles,
  deleteAgentEntryFile,
  listAgentEntryFiles,
  stripAgentsListForDisk,
  syncAgentEntryFilesBestEffort,
  writeAgentEntryFileIfChanged,
} from "./agent-files.js";
import { createConfigIO } from "./io.js";
import type { PlayerOneConfig } from "./types.js";
import { hashConfigSourceRaw } from "./write-transaction.js";

let tmpDir: string;
let env: NodeJS.ProcessEnv;

function writeRawAgentFile(agentDirName: string, content: string): string {
  const dir = path.join(tmpDir, "agents", agentDirName);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, "agent.json");
  fs.writeFileSync(filePath, content, "utf-8");
  return filePath;
}

/** Not a key: only its absence from what is written is checked. */
const apiKey = "fixture-memory-key-value"; // secret-scan-ok: fake fixture

function writeAgentFile(agentDirName: string, agent: Record<string, unknown>): string {
  return writeRawAgentFile(
    agentDirName,
    `${JSON.stringify({ schemaVersion: AGENT_FILE_SCHEMA_VERSION, agent }, null, 2)}\n`,
  );
}

function baseConfig(): PlayerOneConfig {
  return {
    agents: {
      list: [
        { id: "main", default: true, name: "Main" },
        { id: "helper", name: "Helper" },
      ],
    },
  } as PlayerOneConfig;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-files-test-"));
  env = { PLAYER_ONE_AGENT_FILES: "1", PLAYER_ONE_STATE_DIR: tmpDir };
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function createConfigAlias(aliasPath: string, configPath: string, kind: "symlink" | "hardlink"): void {
  if (kind === "symlink") {
    fs.symlinkSync(configPath, aliasPath);
    return;
  }
  fs.linkSync(configPath, aliasPath);
}

function capturePathState(filePath: string): {
  raw: string;
  target: { dev: bigint; ino: bigint; mtimeNs: bigint; nlink: bigint; size: bigint };
  entry: { dev: bigint; ino: bigint; mtimeNs: bigint; nlink: bigint; size: bigint };
  linkTarget: string | null;
} {
  const target = fs.statSync(filePath, { bigint: true });
  const entry = fs.lstatSync(filePath, { bigint: true });
  return {
    raw: fs.readFileSync(filePath, "utf-8"),
    target: {
      dev: target.dev,
      ino: target.ino,
      mtimeNs: target.mtimeNs,
      nlink: target.nlink,
      size: target.size,
    },
    entry: {
      dev: entry.dev,
      ino: entry.ino,
      mtimeNs: entry.mtimeNs,
      nlink: entry.nlink,
      size: entry.size,
    },
    linkTarget: entry.isSymbolicLink() ? fs.readlinkSync(filePath) : null,
  };
}

function captureTreeLayout(root: string): string[] {
  const entries: string[] = [];
  const visit = (directory: string): void => {
    for (const dirent of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, dirent.name);
      const relative = path.relative(root, absolute);
      if (dirent.isSymbolicLink()) {
        entries.push(`link:${relative}->${fs.readlinkSync(absolute)}`);
      } else if (dirent.isDirectory()) {
        entries.push(`dir:${relative}`);
        visit(absolute);
      } else {
        entries.push(`file:${relative}`);
      }
    }
  };
  visit(root);
  return entries.toSorted();
}

function standingBackupContent(params: {
  sourceRaw: string;
  committedRaw: string;
  agents: readonly Record<string, unknown>[];
}): string {
  return `${JSON.stringify(
    {
      format: "player-one-agents-backup-v2",
      savedAt: "2026-08-19T00:00:00.000Z",
      sourceRootHash: hashConfigSourceRaw(params.sourceRaw),
      committedRootHash: hashConfigSourceRaw(params.committedRaw),
      note: "standing backup fixture",
      agents: params.agents,
    },
    null,
    2,
  )}\n`;
}

describe("agentFilesEnabled / agentFilesMode", () => {
  it("defaults to files-only; the env var is an explicit override", () => {
    expect(agentFilesMode({})).toBe("only");
    expect(agentFilesEnabled({})).toBe(true);
    expect(agentFilesMode({ PLAYER_ONE_AGENT_FILES: "only" })).toBe("only");
    expect(agentFilesMode({ PLAYER_ONE_AGENT_FILES: "files-only" })).toBe("only");
    expect(agentFilesMode({ PLAYER_ONE_AGENT_FILES: "1" })).toBe("dual");
    expect(agentFilesMode({ PLAYER_ONE_AGENT_FILES: "true" })).toBe("dual");
    expect(agentFilesMode({ PLAYER_ONE_AGENT_FILES: "0" })).toBe("off");
    expect(agentFilesMode({ PLAYER_ONE_AGENT_FILES: "false" })).toBe("off");
    expect(agentFilesEnabled({ PLAYER_ONE_AGENT_FILES: "0" })).toBe(false);
  });

  it("unit-test processes (VITEST) default to off for hermetic fixtures", () => {
    expect(agentFilesMode({ VITEST: "true" })).toBe("off");
    expect(agentFilesMode({ VITEST: "true", PLAYER_ONE_AGENT_FILES: "only" })).toBe("only");
    expect(agentFilesMode({ VITEST: "true", PLAYER_ONE_AGENT_FILES: "1" })).toBe("dual");
  });
});

describe("stripAgentsListForDisk", () => {
  it("removes only the list in only mode, keeping other agents keys", () => {
    const cfg = {
      agents: { defaults: { model: { primary: "x/y" } }, list: [{ id: "main" }] },
    } as PlayerOneConfig;
    const stripped = stripAgentsListForDisk(cfg, { PLAYER_ONE_AGENT_FILES: "only" });
    expect(stripped.agents?.list).toBeUndefined();
    expect((stripped.agents?.defaults?.model as { primary?: string })?.primary).toBe("x/y");
    // input untouched
    expect(cfg.agents?.list).toHaveLength(1);
  });

  it("is a no-op (same reference) outside only mode, and strips by default", () => {
    const cfg = baseConfig();
    expect(stripAgentsListForDisk(cfg, { PLAYER_ONE_AGENT_FILES: "1" })).toBe(cfg);
    expect(stripAgentsListForDisk(cfg, { PLAYER_ONE_AGENT_FILES: "0" })).toBe(cfg);
    // Default (unset) is files-only: the list is stripped.
    expect(stripAgentsListForDisk(cfg, {}).agents?.list).toBeUndefined();
  });
});

describe("composeAgentsListFromFiles", () => {
  it("returns the same reference when the gate is off", () => {
    writeAgentFile("helper", { id: "helper", name: "FromFile" });
    const cfg = baseConfig();
    const composed = composeAgentsListFromFiles(cfg, {
      env: { ...env, PLAYER_ONE_AGENT_FILES: "0" },
    });
    expect(composed).toBe(cfg);
  });

  it("returns the same reference when no files exist", () => {
    const cfg = baseConfig();
    const composed = composeAgentsListFromFiles(cfg, { env });
    expect(composed).toBe(cfg);
  });

  it("file wins by id, replaced in place with array order preserved", () => {
    writeAgentFile("helper", { id: "helper", name: "FromFile" });
    const composed = composeAgentsListFromFiles(baseConfig(), { env });
    expect(composed.agents?.list?.map((entry) => entry.id)).toEqual(["main", "helper"]);
    expect(composed.agents?.list?.[1]?.name).toBe("FromFile");
    expect(composed.agents?.list?.[0]?.name).toBe("Main");
  });

  it("appends file-only agents sorted by id", () => {
    writeAgentFile("zeta", { id: "zeta", name: "Zeta" });
    writeAgentFile("alpha", { id: "alpha", name: "Alpha" });
    const composed = composeAgentsListFromFiles(baseConfig(), { env });
    expect(composed.agents?.list?.map((entry) => entry.id)).toEqual(["main", "helper", "alpha", "zeta"]);
  });

  it("skips invalid files but composes the valid ones", () => {
    writeRawAgentFile("broken", "{ not json");
    writeRawAgentFile("nowrap", `${JSON.stringify({ id: "nowrap" })}\n`);
    writeAgentFile("bad-schema", { id: "bad-schema", bogusUnknownKey: true });
    writeAgentFile("mismatch", { id: "other-id", name: "Mismatch" });
    writeAgentFile("sc-out", { id: "sc out", name: "Malformed Alias" });
    writeAgentFile("Scout", { id: "Scout", name: "Noncanonical Case" });
    writeAgentFile("good", { id: "good", name: "Good" });
    const warnings: string[] = [];
    const composed = composeAgentsListFromFiles(baseConfig(), {
      env,
      logger: { warn: (msg: string) => warnings.push(msg) },
    });
    expect(composed.agents?.list?.map((entry) => entry.id)).toEqual(["main", "helper", "good"]);
    expect(warnings.length).toBe(6);
  });

  it("loads an agent whose file still carries memory search's retired key settings, without them", () => {
    // Retired 2026-11-12 (one-provider-connection): the strict schema would
    // refuse the file and the agent would go missing, so the reader drops them.
    writeAgentFile("helper", {
      id: "helper",
      name: "FromFile",
      memorySearch: {
        provider: "gemini",
        remote: {
          apiKey: { source: "vault", provider: "player-one", id: "fixture-item" },
          baseUrl: "https://proxy.example/v1",
          headers: { "X-Tenant": "a" },
          batch: { enabled: true },
        },
      },
    });
    const warnings: string[] = [];
    const composed = composeAgentsListFromFiles(baseConfig(), {
      env,
      logger: { warn: (msg: string) => warnings.push(msg) },
    });
    expect(warnings).toEqual([]);
    const helper = composed.agents?.list?.find((entry) => entry.id === "helper");
    expect(helper?.name).toBe("FromFile");
    expect(helper?.memorySearch).toEqual({ provider: "gemini", remote: { batch: { enabled: true } } });
    expect(listAgentEntryFiles(env).issues).toEqual([]);
  });

  it("names the retired settings it dropped from an agent's file, never their values, for the re-add check", () => {
    writeAgentFile("helper", {
      id: "helper",
      memorySearch: {
        provider: "openai",
        remote: { apiKey, baseUrl: "https://proxy.example/v1" },
      },
    });
    writeAgentFile("good", { id: "good", memorySearch: { provider: "openai" } });
    const read = listAgentEntryFiles(env);
    expect(read.retired).toEqual([
      "agents.list[helper].memorySearch.remote.apiKey",
      "agents.list[helper].memorySearch.remote.baseUrl",
    ]);
    expect(JSON.stringify(read.retired)).not.toContain("fixture-memory-key");
  });

  it("allows file-only agents that share another agent's workspace", () => {
    // e.g. a voice agent deliberately rides the main agent's workspace --
    // the runtime only rejects duplicate agentDirs, never shared workspaces.
    writeAgentFile("voice", { id: "voice", workspace: "/ws/main" });
    const cfg = {
      agents: { list: [{ id: "main", default: true, workspace: "/ws/main" }] },
    } as PlayerOneConfig;
    const composed = composeAgentsListFromFiles(cfg, { env });
    expect(composed.agents?.list?.map((entry) => entry.id)).toEqual(["main", "voice"]);
  });

  it("skips a file-only agent whose explicit agentDir collides", () => {
    writeAgentFile("clone", { id: "clone", agentDir: "/state/agents/main" });
    const cfg = {
      agents: { list: [{ id: "main", default: true, agentDir: "/state/agents/main" }] },
    } as PlayerOneConfig;
    const warnings: string[] = [];
    const composed = composeAgentsListFromFiles(cfg, {
      env,
      logger: { warn: (msg: string) => warnings.push(msg) },
    });
    expect(composed.agents?.list?.map((entry) => entry.id)).toEqual(["main"]);
    expect(warnings.length).toBe(1);
  });

  it("does not mutate the input config", () => {
    writeAgentFile("zeta", { id: "zeta" });
    const cfg = baseConfig();
    composeAgentsListFromFiles(cfg, { env });
    expect(cfg.agents?.list?.length).toBe(2);
  });
});

describe("writeAgentEntryFileIfChanged / deleteAgentEntryFile", () => {
  it("writes once, skips unchanged, rewrites on change", () => {
    expect(writeAgentEntryFileIfChanged({ id: "fresh", name: "A" }, env)).toBe(true);
    expect(writeAgentEntryFileIfChanged({ id: "fresh", name: "A" }, env)).toBe(false);
    expect(writeAgentEntryFileIfChanged({ id: "fresh", name: "B" }, env)).toBe(true);
    const { entries } = listAgentEntryFiles(env);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.name).toBe("B");
  });

  it("delete removes the file and tolerates a missing one", () => {
    writeAgentEntryFileIfChanged({ id: "doomed" }, env);
    expect(fs.existsSync(agentFilePath("doomed", env))).toBe(true);
    deleteAgentEntryFile("doomed", env);
    expect(fs.existsSync(agentFilePath("doomed", env))).toBe(false);
    deleteAgentEntryFile("doomed", env); // no throw
  });
});

describe("syncAgentEntryFilesBestEffort", () => {
  it("upserts every entry and never deletes existing files", () => {
    writeAgentFile("orphan", { id: "orphan", name: "Orphan" });
    const written = syncAgentEntryFilesBestEffort(baseConfig(), { env });
    expect(written).toBe(2);
    const { entries } = listAgentEntryFiles(env);
    expect(entries.map((entry) => entry.id).toSorted()).toEqual(["helper", "main", "orphan"]);
  });

  it("is a no-op when the gate is off", () => {
    const written = syncAgentEntryFilesBestEffort(baseConfig(), {
      env: { ...env, PLAYER_ONE_AGENT_FILES: "0" },
    });
    expect(written).toBe(0);
    expect(listAgentEntryFiles(env).entries).toHaveLength(0);
  });
});

describe("migrateAgentsListToFiles", () => {
  const quiet = { info: () => {}, warn: () => {} };

  function configPathInTmp(config: PlayerOneConfig = baseConfig()): string {
    const configPath = path.join(tmpDir, "1p.json");
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf-8");
    return configPath;
  }

  it("returns null when the gate is off", async () => {
    const result = await migrateAgentsListToFiles({
      config: baseConfig(),
      configPath: configPathInTmp(),
      env: { ...env, PLAYER_ONE_AGENT_FILES: "0" },
      logger: quiet,
    });
    expect(result).toBeNull();
  });

  it("splits entries verbatim, verifies, and is idempotent", async () => {
    const configPath = configPathInTmp();
    const first = await migrateAgentsListToFiles({
      config: baseConfig(),
      configPath,
      env,
      logger: quiet,
    });
    expect(first).toEqual({
      total: 2,
      written: 2,
      prunedFromConfig: 0,
      rematerialized: 0,
      divergence: [],
    });

    // Composed view now equals the array (file content is a verbatim copy).
    const composed = composeAgentsListFromFiles(baseConfig(), { env });
    expect(composed.agents?.list).toEqual(baseConfig().agents?.list);

    // A config backup snapshot landed in the .bak ring.
    expect(fs.existsSync(`${configPath}.bak`)).toBe(true);

    const second = await migrateAgentsListToFiles({
      config: baseConfig(),
      configPath,
      env,
      logger: quiet,
    });
    expect(second).toEqual({
      total: 2,
      written: 0,
      prunedFromConfig: 0,
      rematerialized: 0,
      divergence: [],
    });
  });

  it("dual mode rematerializes file-only agents into the on-disk array", async () => {
    writeAgentFile("extra", { id: "extra", name: "Extra" });
    const configPath = path.join(tmpDir, "1p.json");
    fs.writeFileSync(
      configPath,
      `${JSON.stringify({ agents: { list: baseConfig().agents?.list } }, null, 2)}\n`,
      "utf-8",
    );
    const result = await migrateAgentsListToFiles({
      config: baseConfig(),
      configPath,
      env,
      logger: quiet,
    });
    expect(result?.divergence).toEqual(["file-only: extra"]);
    expect(result?.rematerialized).toBe(1);
    const rawDoc = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    expect(rawDoc.agents.list.map((entry: { id: string }) => entry.id)).toEqual(["main", "helper", "extra"]);
    expect(fs.existsSync(agentFilePath("extra", env))).toBe(true);
  });

  it("only mode keeps the array when an entry has no valid agent file", async () => {
    const onlyEnv = { ...env, PLAYER_ONE_AGENT_FILES: "only" };
    const configPath = path.join(tmpDir, "1p.json");
    const legacyConfig = {
      agents: {
        list: [
          { id: "main", default: true, name: "Main" },
          { id: "Scout", name: "Legacy noncanonical id" },
        ],
      },
    } as PlayerOneConfig;
    fs.writeFileSync(configPath, `${JSON.stringify(legacyConfig, null, 2)}\n`, "utf-8");

    const result = await migrateAgentsListToFiles({
      config: legacyConfig,
      configPath,
      env: onlyEnv,
      logger: quiet,
    });

    expect(result?.prunedFromConfig).toBe(0);
    expect(result?.divergence).toEqual(
      expect.arrayContaining([expect.stringContaining("invalid-file:"), "missing-file: Scout"]),
    );
    const rawDoc = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    expect(rawDoc.agents.list).toEqual(legacyConfig.agents?.list);
    expect(fs.existsSync(path.join(tmpDir, AGENTS_BACKUP_BASENAME))).toBe(false);
  });

  it("only mode prunes the array, keeps a standing backup, and is idempotent", async () => {
    const onlyEnv = { ...env, PLAYER_ONE_AGENT_FILES: "only" };
    const configPath = path.join(tmpDir, "1p.json");
    const original = {
      agents: { defaults: { model: { primary: "x/y" } }, list: baseConfig().agents?.list },
      gateway: { port: 18789 },
    };
    fs.writeFileSync(configPath, `${JSON.stringify(original, null, 2)}\n`, "utf-8");

    const first = await migrateAgentsListToFiles({
      config: baseConfig(),
      configPath,
      env: onlyEnv,
      logger: quiet,
    });
    expect(first?.written).toBe(2);
    expect(first?.prunedFromConfig).toBe(2);
    expect(first?.divergence).toEqual([]);

    // Array gone from disk; everything else intact.
    const rawDoc = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    expect(rawDoc.agents.list).toBeUndefined();
    expect(rawDoc.agents.defaults.model.primary).toBe("x/y");
    expect(rawDoc.gateway.port).toBe(18789);

    // Standing backup holds the pruned list verbatim.
    const backupPath = path.join(tmpDir, AGENTS_BACKUP_BASENAME);
    const backup = JSON.parse(fs.readFileSync(backupPath, "utf-8"));
    expect(backup.agents.map((entry: { id: string }) => entry.id)).toEqual(["main", "helper"]);

    // The composed view still serves both agents from files alone.
    const composed = composeAgentsListFromFiles({ agents: { defaults: original.agents.defaults } } as PlayerOneConfig, {
      env: onlyEnv,
    });
    expect(composed.agents?.list?.map((entry) => entry.id)).toEqual(["helper", "main"]);

    // Second boot: nothing to write, nothing to prune, no divergence noise.
    const second = await migrateAgentsListToFiles({
      config: { agents: { defaults: original.agents.defaults } } as PlayerOneConfig,
      configPath,
      env: onlyEnv,
      logger: quiet,
    });
    expect(second).toEqual({
      total: 0,
      written: 0,
      prunedFromConfig: 0,
      rematerialized: 0,
      divergence: [],
    });

    // Downgrade path: boot in dual mode rematerializes the array from files.
    const downgrade = await migrateAgentsListToFiles({
      config: { agents: { defaults: original.agents.defaults } } as PlayerOneConfig,
      configPath,
      env,
      logger: quiet,
    });
    expect(downgrade?.rematerialized).toBe(2);
    const restored = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    expect(restored.agents.list.map((entry: { id: string }) => entry.id).toSorted()).toEqual(["helper", "main"]);
  });

  it.each([
    { artifact: "final", alias: "direct" },
    { artifact: "pending", alias: "direct" },
    { artifact: "final", alias: "symlink" },
    { artifact: "final", alias: "hardlink" },
    { artifact: "pending", alias: "symlink" },
    { artifact: "pending", alias: "hardlink" },
  ] as const)(
    "fails closed without touching config sources when the $artifact standing-backup path is a $alias include collision",
    async ({ artifact, alias }) => {
      const onlyEnv = { ...env, PLAYER_ONE_AGENT_FILES: "only" };
      const configPath = path.join(tmpDir, "1p.json");
      const artifactPath = path.join(
        tmpDir,
        artifact === "final" ? AGENTS_BACKUP_BASENAME : AGENTS_BACKUP_PENDING_BASENAME,
      );
      const includePath = alias === "direct" ? artifactPath : path.join(tmpDir, `included-${artifact}-${alias}.json`);
      const includeRaw = `${JSON.stringify(
        { env: { vars: { INCLUDE_SENTINEL: `${artifact}-${alias}` } } },
        null,
        2,
      )}\n`;
      const agents = structuredClone(baseConfig().agents?.list ?? []);
      const source = {
        $include: `./${path.basename(includePath)}`,
        agents: { list: agents },
        logging: { level: "info" },
      };
      const sourceRaw = `${JSON.stringify(source, null, 2)}\n`;
      fs.writeFileSync(includePath, includeRaw, "utf-8");
      if (alias !== "direct") {
        createConfigAlias(artifactPath, includePath, alias);
      }
      fs.writeFileSync(configPath, sourceRaw, "utf-8");
      const agentPaths = agents.map((agent) => writeAgentFile(agent.id, agent));

      const before = {
        root: capturePathState(configPath),
        include: capturePathState(includePath),
        artifact: capturePathState(artifactPath),
        agents: agentPaths.map((agentPath) => capturePathState(agentPath)),
        layout: captureTreeLayout(tmpDir),
      };
      const logger = { info: vi.fn(), warn: vi.fn() };

      const result = await migrateAgentsListToFiles({
        config: source as PlayerOneConfig,
        configPath,
        env: onlyEnv,
        logger,
      });

      expect(result?.prunedFromConfig).toBe(0);
      expect(capturePathState(configPath)).toEqual(before.root);
      expect(capturePathState(includePath)).toEqual(before.include);
      expect(capturePathState(artifactPath)).toEqual(before.artifact);
      expect(agentPaths.map((agentPath) => capturePathState(agentPath))).toEqual(before.agents);
      expect(captureTreeLayout(tmpDir)).toEqual(before.layout);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/artifact|changed|collision|conflict|failed|include|retry/iu),
      );
    },
  );

  it("secures the exact legacy roster when an offline central writer performs the first files-only prune", async () => {
    const onlyEnv = { ...env, PLAYER_ONE_AGENT_FILES: "only" };
    const configPath = path.join(tmpDir, "1p.json");
    const agents = structuredClone(baseConfig().agents?.list ?? []);
    fs.writeFileSync(
      configPath,
      `${JSON.stringify({ agents: { list: agents }, logging: { level: "info" } }, null, 2)}\n`,
      "utf-8",
    );
    const io = createConfigIO({
      configPath,
      env: onlyEnv,
      homedir: () => tmpDir,
      logger: console,
    });
    const read = await io.readConfigFileSnapshotForWrite();

    await io.writeConfigFile({ ...read.snapshot.config, logging: { level: "debug" } }, read.writeOptions);

    const diskConfig = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    expect(diskConfig.agents.list).toBeUndefined();
    expect(diskConfig.logging.level).toBe("debug");
    for (const agent of agents) {
      expect(JSON.parse(fs.readFileSync(agentFilePath(agent.id, onlyEnv), "utf-8")).agent).toEqual(agent);
    }
    expect(JSON.parse(fs.readFileSync(path.join(tmpDir, AGENTS_BACKUP_BASENAME), "utf-8")).agents).toEqual(agents);
    expect(fs.existsSync(path.join(tmpDir, AGENTS_BACKUP_PENDING_BASENAME))).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "uses the authoritative target directory for migration and pending recovery through a cross-directory config symlink",
    async () => {
      const onlyEnv = { ...env, PLAYER_ONE_AGENT_FILES: "only" };
      const configuredDir = path.join(tmpDir, "configured");
      const authoritativeDir = path.join(tmpDir, "authoritative");
      fs.mkdirSync(configuredDir, { recursive: true });
      fs.mkdirSync(authoritativeDir, { recursive: true });
      const configuredPath = path.join(configuredDir, "1p.json");
      const authoritativePath = path.join(authoritativeDir, "1p.json");
      const backupPath = path.join(authoritativeDir, AGENTS_BACKUP_BASENAME);
      const pendingPath = path.join(authoritativeDir, AGENTS_BACKUP_PENDING_BASENAME);
      const agents = structuredClone(baseConfig().agents?.list ?? []);
      const source = {
        agents: { list: agents },
        logging: { level: "info" },
      } satisfies PlayerOneConfig;
      const sourceRaw = `${JSON.stringify(source, null, 2)}\n`;
      fs.writeFileSync(authoritativePath, sourceRaw, "utf-8");
      fs.symlinkSync(authoritativePath, configuredPath);
      const originalLink = fs.readlinkSync(configuredPath);

      const first = await migrateAgentsListToFiles({
        config: source,
        configPath: configuredPath,
        env: onlyEnv,
        logger: quiet,
      });

      expect(first?.prunedFromConfig).toBe(agents.length);
      expect(fs.lstatSync(configuredPath).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(configuredPath)).toBe(originalLink);
      const committedRaw = fs.readFileSync(authoritativePath, "utf-8");
      expect(JSON.parse(committedRaw).agents.list).toBeUndefined();
      expect(JSON.parse(fs.readFileSync(backupPath, "utf-8")).agents).toEqual(agents);
      expect(fs.existsSync(path.join(configuredDir, AGENTS_BACKUP_BASENAME))).toBe(false);
      expect(fs.existsSync(path.join(configuredDir, AGENTS_BACKUP_PENDING_BASENAME))).toBe(false);
      expect(fs.existsSync(`${configuredPath}.bak`)).toBe(false);
      expect(fs.existsSync(`${authoritativePath}.bak`)).toBe(true);

      fs.rmSync(backupPath);
      const interruptedBackup = standingBackupContent({ sourceRaw, committedRaw, agents });
      fs.writeFileSync(pendingPath, interruptedBackup, "utf-8");

      await migrateAgentsListToFiles({
        config: {} as PlayerOneConfig,
        configPath: configuredPath,
        env: onlyEnv,
        logger: quiet,
      });

      expect(fs.readFileSync(backupPath, "utf-8")).toBe(interruptedBackup);
      expect(fs.existsSync(pendingPath)).toBe(false);
      expect(fs.readFileSync(authoritativePath, "utf-8")).toBe(committedRaw);
      expect(fs.lstatSync(configuredPath).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(configuredPath)).toBe(originalLink);
    },
  );

  it.each(["symlink", "hardlink"] as const)(
    "fails closed before normal publication when the backup is a root %s alias",
    async (aliasKind) => {
      const onlyEnv = { ...env, PLAYER_ONE_AGENT_FILES: "only" };
      const configPath = path.join(tmpDir, "1p.json");
      const pendingPath = path.join(tmpDir, AGENTS_BACKUP_PENDING_BASENAME);
      const backupPath = path.join(tmpDir, AGENTS_BACKUP_BASENAME);
      const source = {
        agents: { list: baseConfig().agents?.list },
        logging: { level: "info" },
      } satisfies PlayerOneConfig;
      const sourceRaw = `${JSON.stringify(source, null, 2)}\n`;
      fs.writeFileSync(configPath, sourceRaw, "utf-8");
      createConfigAlias(backupPath, configPath, aliasKind);
      const logger = { info: vi.fn(), warn: vi.fn() };

      const result = await migrateAgentsListToFiles({
        config: source,
        configPath,
        env: onlyEnv,
        logger,
      });

      expect(result?.prunedFromConfig).toBe(0);
      expect(fs.readFileSync(configPath, "utf-8")).toBe(sourceRaw);
      expect(fs.existsSync(pendingPath)).toBe(false);
      expect(fs.statSync(backupPath).ino).toBe(fs.statSync(configPath).ino);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/alias|conflict|retry|failed/iu));
    },
  );

  it.each(["symlink", "hardlink"] as const)(
    "fails closed before normal publication when the pending backup is a root %s alias",
    async (aliasKind) => {
      const onlyEnv = { ...env, PLAYER_ONE_AGENT_FILES: "only" };
      const configPath = path.join(tmpDir, "1p.json");
      const pendingPath = path.join(tmpDir, AGENTS_BACKUP_PENDING_BASENAME);
      const backupPath = path.join(tmpDir, AGENTS_BACKUP_BASENAME);
      const source = {
        agents: { list: baseConfig().agents?.list },
        logging: { level: "info" },
      } satisfies PlayerOneConfig;
      const sourceRaw = `${JSON.stringify(source, null, 2)}\n`;
      fs.writeFileSync(configPath, sourceRaw, "utf-8");
      createConfigAlias(pendingPath, configPath, aliasKind);
      const logger = { info: vi.fn(), warn: vi.fn() };

      const result = await migrateAgentsListToFiles({
        config: source,
        configPath,
        env: onlyEnv,
        logger,
      });

      expect(result?.prunedFromConfig).toBe(0);
      expect(fs.readFileSync(configPath, "utf-8")).toBe(sourceRaw);
      expect(fs.statSync(pendingPath).ino).toBe(fs.statSync(configPath).ino);
      expect(fs.existsSync(backupPath)).toBe(false);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/alias|conflict|retry|failed/iu));
    },
  );

  it.each(["symlink", "hardlink"] as const)(
    "fails closed when boot-time pending finalization targets a root %s alias",
    async (aliasKind) => {
      const onlyEnv = { ...env, PLAYER_ONE_AGENT_FILES: "only" };
      const configPath = path.join(tmpDir, "1p.json");
      const pendingPath = path.join(tmpDir, AGENTS_BACKUP_PENDING_BASENAME);
      const backupPath = path.join(tmpDir, AGENTS_BACKUP_BASENAME);
      const agents = (baseConfig().agents?.list ?? []) as Array<Record<string, unknown>>;
      const sourceRaw = `${JSON.stringify({ agents: { list: agents } }, null, 2)}\n`;
      const committedRaw = `${JSON.stringify({ agents: {} }, null, 2)}\n`;
      fs.writeFileSync(configPath, committedRaw, "utf-8");
      fs.writeFileSync(pendingPath, standingBackupContent({ sourceRaw, committedRaw, agents }), "utf-8");
      createConfigAlias(backupPath, configPath, aliasKind);
      const logger = { info: vi.fn(), warn: vi.fn() };

      await migrateAgentsListToFiles({
        config: {} as PlayerOneConfig,
        configPath,
        env: onlyEnv,
        logger,
      });

      expect(fs.readFileSync(configPath, "utf-8")).toBe(committedRaw);
      expect(fs.readFileSync(pendingPath, "utf-8")).toContain("player-one-agents-backup-v2");
      expect(fs.statSync(backupPath).ino).toBe(fs.statSync(configPath).ino);
      expect(logger.info).not.toHaveBeenCalledWith(expect.stringMatching(/finalized/iu));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/alias|conflict|retry|failed/iu));
    },
  );

  it.each(["symlink", "hardlink"] as const)(
    "fails closed when boot recovery sees a pending root %s alias",
    async (aliasKind) => {
      const onlyEnv = { ...env, PLAYER_ONE_AGENT_FILES: "only" };
      const configPath = path.join(tmpDir, "1p.json");
      const pendingPath = path.join(tmpDir, AGENTS_BACKUP_PENDING_BASENAME);
      const backupPath = path.join(tmpDir, AGENTS_BACKUP_BASENAME);
      const committedRaw = `${JSON.stringify({ agents: {} }, null, 2)}\n`;
      fs.writeFileSync(configPath, committedRaw, "utf-8");
      createConfigAlias(pendingPath, configPath, aliasKind);
      const logger = { info: vi.fn(), warn: vi.fn() };

      await migrateAgentsListToFiles({
        config: {} as PlayerOneConfig,
        configPath,
        env: onlyEnv,
        logger,
      });

      expect(fs.readFileSync(configPath, "utf-8")).toBe(committedRaw);
      expect(fs.statSync(pendingPath).ino).toBe(fs.statSync(configPath).ino);
      expect(fs.existsSync(backupPath)).toBe(false);
      expect(logger.info).not.toHaveBeenCalledWith(expect.stringMatching(/finalized/iu));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/alias|conflict|retry|failed/iu));
    },
  );

  it("removes a pre-commit pending backup when the root still carries the roster", async () => {
    const configPath = path.join(tmpDir, "1p.json");
    const pendingPath = path.join(tmpDir, AGENTS_BACKUP_PENDING_BASENAME);
    const backupPath = path.join(tmpDir, AGENTS_BACKUP_BASENAME);
    const agents = (baseConfig().agents?.list ?? []) as Array<Record<string, unknown>>;
    const sourceRaw = `${JSON.stringify({ agents: { list: agents } }, null, 2)}\n`;
    const committedRaw = `${JSON.stringify({ agents: {} }, null, 2)}\n`;
    fs.writeFileSync(configPath, sourceRaw, "utf-8");
    fs.writeFileSync(pendingPath, standingBackupContent({ sourceRaw, committedRaw, agents }), "utf-8");

    await migrateAgentsListToFiles({
      config: baseConfig(),
      configPath,
      env,
      logger: quiet,
    });

    expect(fs.existsSync(pendingPath)).toBe(false);
    expect(fs.existsSync(backupPath)).toBe(false);
    expect(fs.readFileSync(configPath, "utf-8")).toBe(sourceRaw);
  });

  it("removes an invalid pending backup without publishing it", async () => {
    const configPath = path.join(tmpDir, "1p.json");
    const pendingPath = path.join(tmpDir, AGENTS_BACKUP_PENDING_BASENAME);
    const backupPath = path.join(tmpDir, AGENTS_BACKUP_BASENAME);
    const sourceRaw = `${JSON.stringify(baseConfig(), null, 2)}\n`;
    fs.writeFileSync(configPath, sourceRaw, "utf-8");
    fs.writeFileSync(pendingPath, "{ definitely not json\n", "utf-8");
    const logger = { info: vi.fn(), warn: vi.fn() };

    await migrateAgentsListToFiles({
      config: baseConfig(),
      configPath,
      env,
      logger,
    });

    expect(fs.existsSync(pendingPath)).toBe(false);
    expect(fs.existsSync(backupPath)).toBe(false);
    expect(fs.readFileSync(configPath, "utf-8")).toBe(sourceRaw);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/invalid|removed/iu));
  });

  it.each(["symlink", "hardlink"] as const)(
    "fails closed when the standing-backup target becomes a root %s alias before copy fallback",
    async (aliasKind) => {
      const onlyEnv = { ...env, PLAYER_ONE_AGENT_FILES: "only" };
      const configPath = path.join(tmpDir, "1p.json");
      const pendingPath = path.join(tmpDir, AGENTS_BACKUP_PENDING_BASENAME);
      const backupPath = path.join(tmpDir, AGENTS_BACKUP_BASENAME);
      const source = {
        agents: { list: baseConfig().agents?.list },
        logging: { level: "info" },
      } satisfies PlayerOneConfig;
      const committedRaw = `${JSON.stringify({ agents: {}, logging: { level: "info" } }, null, 2)}\n`;
      fs.writeFileSync(configPath, `${JSON.stringify(source, null, 2)}\n`, "utf-8");
      const realRename = fs.promises.rename.bind(fs.promises);
      vi.spyOn(fs.promises, "rename").mockImplementation(async (sourcePath, targetPath) => {
        if (
          path.resolve(String(sourcePath)) === path.resolve(pendingPath) &&
          path.resolve(String(targetPath)) === path.resolve(backupPath)
        ) {
          createConfigAlias(backupPath, configPath, aliasKind);
          throw Object.assign(new Error("force copy fallback"), { code: "EPERM" });
        }
        await realRename(sourcePath, targetPath);
      });
      const logger = { info: vi.fn(), warn: vi.fn() };

      await migrateAgentsListToFiles({
        config: source,
        configPath,
        env: onlyEnv,
        logger,
      });

      expect(fs.readFileSync(configPath, "utf-8")).toBe(committedRaw);
      expect(fs.readFileSync(pendingPath, "utf-8")).toContain("player-one-agents-backup-v2");
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/persisted|finaliz/iu));
    },
  );

  it.each(["symlink", "hardlink"] as const)(
    "fails closed when boot recovery sees a root %s alias before copy fallback",
    async (aliasKind) => {
      const onlyEnv = { ...env, PLAYER_ONE_AGENT_FILES: "only" };
      const configPath = path.join(tmpDir, "1p.json");
      const pendingPath = path.join(tmpDir, AGENTS_BACKUP_PENDING_BASENAME);
      const backupPath = path.join(tmpDir, AGENTS_BACKUP_BASENAME);
      const agents = (baseConfig().agents?.list ?? []) as Array<Record<string, unknown>>;
      const sourceRaw = `${JSON.stringify({ agents: { list: agents } }, null, 2)}\n`;
      const committedRaw = `${JSON.stringify({ agents: {} }, null, 2)}\n`;
      const pendingRaw = standingBackupContent({ sourceRaw, committedRaw, agents });
      fs.writeFileSync(configPath, committedRaw, "utf-8");
      fs.writeFileSync(pendingPath, pendingRaw, "utf-8");
      const realRenameSync = fs.renameSync.bind(fs);
      vi.spyOn(fs, "renameSync").mockImplementation((sourcePath, targetPath) => {
        if (
          path.resolve(String(sourcePath)) === path.resolve(pendingPath) &&
          path.resolve(String(targetPath)) === path.resolve(backupPath)
        ) {
          createConfigAlias(backupPath, configPath, aliasKind);
          throw Object.assign(new Error("force recovery copy fallback"), { code: "EPERM" });
        }
        realRenameSync(sourcePath, targetPath);
      });
      const logger = { info: vi.fn(), warn: vi.fn() };

      await migrateAgentsListToFiles({
        config: {} as PlayerOneConfig,
        configPath,
        env: onlyEnv,
        logger,
      });

      expect(fs.readFileSync(configPath, "utf-8")).toBe(committedRaw);
      expect(fs.readFileSync(pendingPath, "utf-8")).toBe(pendingRaw);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/failed|retry|changed/iu));
    },
  );
});

describe("deletion tombstone", () => {
  it("the mirror refuses to re-create a tombstoned agent file (stale-list resurrection)", () => {
    // Agent existed, then was deleted: file gone, tombstone present.
    writeAgentDeletionTombstone("helper", env);
    expect(hasAgentDeletionTombstone("helper", env)).toBe(true);

    // A config write carrying a STALE list (composed before the deletion)
    // mirrors upsert-only -- without the tombstone this would re-materialise
    // helper's agent.json and resurrect the deleted agent.
    const written = syncAgentEntryFilesBestEffort(baseConfig(), { env });
    expect(fs.existsSync(agentFilePath("helper", env))).toBe(false);
    // main (not tombstoned) still mirrors normally.
    expect(fs.existsSync(agentFilePath("main", env))).toBe(true);
    expect(written).toBe(1);
  });

  it("updates to an EXISTING file are not blocked by a stale tombstone", () => {
    writeAgentFile("helper", { id: "helper", name: "Old Name" });
    writeAgentDeletionTombstone("helper", env);
    const changed = writeAgentEntryFileIfChanged({ id: "helper", name: "New Name" } as never, env);
    expect(changed).toBe(true);
  });

  it("clearing the tombstone re-enables mirroring for an intentionally reused id", () => {
    writeAgentDeletionTombstone("helper", env);
    clearAgentDeletionTombstone("helper", env);
    expect(hasAgentDeletionTombstone("helper", env)).toBe(false);
    syncAgentEntryFilesBestEffort(baseConfig(), { env });
    expect(fs.existsSync(agentFilePath("helper", env))).toBe(true);
  });
});

describe("agentsDirFingerprint", () => {
  it("changes when an agent is created or removed", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-fingerprint-"));
    const env = { PLAYER_ONE_STATE_DIR: dir, PLAYER_ONE_TEST_FAST: "1", PLAYER_ONE_AGENT_FILES: "only" };
    try {
      const agentsDir = path.join(dir, "agents");
      fs.mkdirSync(agentsDir, { recursive: true });
      // A directory's mtime comes from the coarse clock and its size stays
      // 4096, so two changes inside one tick read the same: start each step
      // from a time the change itself cannot produce.
      const fromEpoch = () => {
        fs.utimesSync(agentsDir, new Date(0), new Date(0));
        return agentsDirFingerprint(env);
      };
      const empty = fromEpoch();

      fs.mkdirSync(path.join(agentsDir, "wanda"), { recursive: true });
      const created = agentsDirFingerprint(env);
      expect(created).not.toBe(empty);

      const before = fromEpoch();
      fs.rmSync(path.join(agentsDir, "wanda"), { recursive: true, force: true });
      const removed = agentsDirFingerprint(env);
      expect(removed).not.toBe(before);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is null when the agent-files layer is off", () => {
    expect(agentsDirFingerprint({ PLAYER_ONE_AGENT_FILES: "off" })).toBeNull();
  });
});

describe("deleteAgentEntryFile removes the capability card", () => {
  it("deletes profile.json so a recreated agent cannot inherit it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-delete-card-"));
    const env = { PLAYER_ONE_STATE_DIR: dir, PLAYER_ONE_TEST_FAST: "1", PLAYER_ONE_AGENT_FILES: "only" };
    try {
      const agentDir = path.join(dir, "agents", "wanda");
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(
        path.join(agentDir, "agent.json"),
        `${JSON.stringify({ schemaVersion: 1, agent: { id: "wanda" } })}\n`,
      );
      fs.writeFileSync(
        path.join(agentDir, "profile.json"),
        `${JSON.stringify({ agentId: "wanda", domain: "travel", role: "worker" })}\n`,
      );

      deleteAgentEntryFile("wanda", env);

      expect(fs.existsSync(path.join(agentDir, "agent.json"))).toBe(false);
      expect(fs.existsSync(path.join(agentDir, "profile.json"))).toBe(false);
      // The tombstone stays: it is what stops a stale write resurrecting it.
      expect(fs.existsSync(path.join(agentDir, ".deleted"))).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is a no-op when the agent carries no card", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-delete-nocard-"));
    const env = { PLAYER_ONE_STATE_DIR: dir, PLAYER_ONE_TEST_FAST: "1", PLAYER_ONE_AGENT_FILES: "only" };
    try {
      fs.mkdirSync(path.join(dir, "agents", "wanda"), { recursive: true });
      expect(() => deleteAgentEntryFile("wanda", env)).not.toThrow();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
