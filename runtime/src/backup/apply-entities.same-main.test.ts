import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  agentDeletionTombstonePath,
  agentFilePath,
  agentFilesMode,
  clearAgentEntryFilesCache,
} from "../config/agent-files.js";
import {
  clearConfigCache,
  clearConfigSnapshotCache,
  clearRuntimeConfigSnapshot,
  loadConfig,
  readConfigFileSnapshotForWrite,
  setRuntimeConfigSnapshot,
  setRuntimeConfigSnapshotRefreshHandler,
} from "../config/io.js";
import type { PlayerOneConfig } from "../config/types.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { agentApplier } from "./apply-entities.js";
import type { ApplyContext } from "./apply-types.js";
import { RestoreHoldCollector } from "./restore-hold.js";

let tmp: string;
let savedEnv: Record<string, string | undefined>;

function reloadConfigFromDisk(): PlayerOneConfig {
  clearRuntimeConfigSnapshot();
  clearConfigSnapshotCache();
  clearConfigCache();
  clearAgentEntryFilesCache();
  return loadConfig();
}

function resetConfigRuntime(): void {
  setRuntimeConfigSnapshotRefreshHandler(null);
  clearRuntimeConfigSnapshot();
  clearConfigSnapshotCache();
  clearConfigCache();
  clearAgentEntryFilesCache();
}

async function seedLiveFilesOnlyAgents(
  extraAgents: Array<{ id: string; entry: Record<string, unknown>; workspace: string; soul: string }> = [],
  tombstones: string[] = [],
): Promise<{ mainWs: string; liveMain: Record<string, unknown> }> {
  const stateDir = process.env.PLAYER_ONE_STATE_DIR!;
  const configPath = process.env.PLAYER_ONE_CONFIG_PATH!;
  const mainWs = join(tmp, "workspaces", "main");
  mkdirSync(mainWs, { recursive: true });
  writeFileSync(join(mainWs, "SOUL.md"), "target main\n");

  // On-disk 1p.json in files-only mode carries no agents.list.
  const sourceConfig: PlayerOneConfig = {
    gateway: { mode: "local" },
  };
  writeFileSync(configPath, `${JSON.stringify(sourceConfig, null, 2)}\n`);

  // Same shape deploy/1p.json seeds for main: no agentDir.
  const liveMain: Record<string, unknown> = {
    id: "main",
    default: true,
    workspace: mainWs,
    subagents: { allowAgents: ["*"] },
    identity: { emoji: "\u{1f916}" },
  };
  mkdirSync(join(stateDir, "agents", "main"), { recursive: true });
  writeFileSync(agentFilePath("main"), `${JSON.stringify({ schemaVersion: 1, agent: liveMain }, null, 2)}\n`);

  for (const extra of extraAgents) {
    mkdirSync(extra.workspace, { recursive: true });
    writeFileSync(join(extra.workspace, "SOUL.md"), extra.soul);
    mkdirSync(join(stateDir, "agents", extra.id), { recursive: true });
    writeFileSync(agentFilePath(extra.id), `${JSON.stringify({ schemaVersion: 1, agent: extra.entry }, null, 2)}\n`);
  }
  for (const agentId of tombstones) {
    mkdirSync(join(stateDir, "agents", agentId), { recursive: true });
    writeFileSync(agentDeletionTombstonePath(agentId), `${new Date().toISOString()}\n`);
  }

  // Mirror a live gateway: runtime snapshot composes agent files while the
  // source snapshot stays at the disk-stripped shape without agents.list.
  const baseline = await readConfigFileSnapshotForWrite();
  setRuntimeConfigSnapshot(
    structuredClone(sourceConfig),
    structuredClone(sourceConfig),
    baseline.writeOptions.expectedConfigSource,
  );
  return { mainWs, liveMain };
}

function stagePackedAgent(
  stagingDir: string,
  id: string,
  entry: Record<string, unknown>,
  soul = `source ${id}\n`,
): void {
  const agentDir = join(stagingDir, "agents", id);
  mkdirSync(join(agentDir, "workspace"), { recursive: true });
  const packed = { ...entry };
  delete packed.workspace;
  delete packed.agentDir;
  writeFileSync(join(agentDir, "config.json"), `${JSON.stringify(packed, null, 2)}\n`);
  writeFileSync(join(agentDir, "workspace", "SOUL.md"), soul);
}

function agentEntity(id: string, name = id): Parameters<typeof agentApplier.apply>[0] {
  return {
    type: "agent",
    id,
    name,
    path: `agents/${id}/config.json`,
    sha256: "0".repeat(64),
    bytes: 0,
    deps: [],
    partNumber: 1,
  };
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "backup-same-main-")));
  savedEnv = {
    PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
    PLAYER_ONE_HOME: process.env.PLAYER_ONE_HOME,
    PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
    WORKSPACE_BASE_PATH: process.env.WORKSPACE_BASE_PATH,
    PLAYER_ONE_AGENT_FILES: process.env.PLAYER_ONE_AGENT_FILES,
  };
  process.env.PLAYER_ONE_STATE_DIR = join(tmp, "state");
  process.env.PLAYER_ONE_HOME = join(tmp, "home");
  process.env.PLAYER_ONE_CONFIG_PATH = join(tmp, "state", "1p.json");
  process.env.WORKSPACE_BASE_PATH = join(tmp, "workspaces");
  process.env.PLAYER_ONE_AGENT_FILES = "only";
  mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  mkdirSync(process.env.PLAYER_ONE_HOME, { recursive: true });
  setOrchestrationDbPathForTests(join(tmp, "data", "orchestration.db"));
  setPlayerOneDbPathForTests(join(tmp, "data", "1p.db"));
  resetConfigRuntime();
});

afterEach(() => {
  resetConfigRuntime();
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe("full restore of main in files-only mode with an active runtime config snapshot", () => {
  it("restores main when its backed-up entry equals the live entry", async () => {
    const { mainWs, liveMain } = await seedLiveFilesOnlyAgents();
    const stagingDir = join(tmp, "staging");
    stagePackedAgent(stagingDir, "main", liveMain);

    const applied = await agentApplier.apply(agentEntity("main", "Main"), {
      stagingDir,
      resolution: "overwrite",
      includeSecrets: true,
      hold: new RestoreHoldCollector(),
      fsUndo: [],
      fsCleanup: [],
    } as ApplyContext);

    expect(applied).toBe(true);
    expect(readFileSync(join(mainWs, "SOUL.md"), "utf-8")).toBe("source main\n");
    const stored = JSON.parse(readFileSync(agentFilePath("main"), "utf-8")) as { agent: Record<string, unknown> };
    expect(stored.agent).toEqual(liveMain);
  });

  it("restores main when one setting in the backed-up entry differs from the live entry", async () => {
    const { mainWs, liveMain } = await seedLiveFilesOnlyAgents();
    const changedMain = { ...liveMain, identity: { emoji: "\u{1f98a}" } };
    const stagingDir = join(tmp, "staging");
    stagePackedAgent(stagingDir, "main", changedMain);

    const applied = await agentApplier.apply(agentEntity("main", "Main"), {
      stagingDir,
      resolution: "overwrite",
      includeSecrets: true,
      hold: new RestoreHoldCollector(),
      fsUndo: [],
      fsCleanup: [],
    } as ApplyContext);

    expect(applied).toBe(true);
    expect(readFileSync(join(mainWs, "SOUL.md"), "utf-8")).toBe("source main\n");
    const stored = JSON.parse(readFileSync(agentFilePath("main"), "utf-8")) as { agent: Record<string, unknown> };
    expect(stored.agent).toEqual(changedMain);
  });

  it("restores a changed agent then an identical main, and undo leaves main's entry untouched", async () => {
    const generalWs = join(tmp, "workspaces", "general");
    const liveGeneral: Record<string, unknown> = {
      id: "general",
      workspace: generalWs,
      agentDir: join(tmp, "home", ".1p", "agents", "general", "agent"),
    };
    const { mainWs, liveMain } = await seedLiveFilesOnlyAgents([
      { id: "general", entry: liveGeneral, workspace: generalWs, soul: "target general\n" },
    ]);

    const mainFilePath = agentFilePath("main");

    const stagingDir = join(tmp, "staging");
    stagePackedAgent(stagingDir, "general", liveGeneral);
    stagePackedAgent(stagingDir, "main", liveMain);

    const hold = new RestoreHoldCollector();
    const fsUndo: Array<() => void | Promise<void>> = [];
    const ctx: ApplyContext = {
      stagingDir,
      resolution: "overwrite",
      includeSecrets: true,
      hold,
      fsUndo,
      fsCleanup: [],
    };

    // First agent differs (live has agentDir; packed entry strips agentDir).
    // That roster write may normalize main's JSON key order to schema order,
    // without changing any of main's settings.
    expect(await agentApplier.apply(agentEntity("general", "General"), ctx)).toBe(true);
    const generalAfterApply = JSON.parse(readFileSync(agentFilePath("general"), "utf-8")) as {
      agent: Record<string, unknown>;
    };
    expect(generalAfterApply.agent).toEqual({ id: "general", workspace: generalWs });
    const mainAfterGeneral = JSON.parse(readFileSync(mainFilePath, "utf-8")) as {
      agent: Record<string, unknown>;
    };
    expect(mainAfterGeneral.agent).toEqual(liveMain);

    // Snapshot main's file right before main's own apply so we verify that
    // main's SKIP_WRITE apply and the later rollback leave main's file untouched.
    const mainRawBeforeMain = readFileSync(mainFilePath, "utf-8");
    const mainInoBeforeMain = statSync(mainFilePath).ino;

    // Second agent (main) equals the live entry and succeeds without rewriting main's agent.json.
    expect(await agentApplier.apply(agentEntity("main", "Main"), ctx)).toBe(true);
    expect(readFileSync(join(mainWs, "SOUL.md"), "utf-8")).toBe("source main\n");
    expect(readFileSync(mainFilePath, "utf-8")).toBe(mainRawBeforeMain);
    if (process.platform !== "win32") {
      expect(statSync(mainFilePath).ino).toBe(mainInoBeforeMain);
    }

    // Undo after a later failure restores general's entry and both workspaces, leaving main's agent.json untouched.
    for (const step of fsUndo.toReversed()) {
      await step();
    }
    const generalAfterUndo = JSON.parse(readFileSync(agentFilePath("general"), "utf-8")) as {
      agent: Record<string, unknown>;
    };
    expect(generalAfterUndo.agent).toEqual(liveGeneral);
    expect(readFileSync(join(generalWs, "SOUL.md"), "utf-8")).toBe("target general\n");
    expect(readFileSync(join(mainWs, "SOUL.md"), "utf-8")).toBe("target main\n");
    expect(readFileSync(mainFilePath, "utf-8")).toBe(mainRawBeforeMain);
    if (process.platform !== "win32") {
      expect(statSync(mainFilePath).ino).toBe(mainInoBeforeMain);
    }
    const mainAfterUndo = JSON.parse(readFileSync(mainFilePath, "utf-8")) as {
      agent: Record<string, unknown>;
    };
    expect(mainAfterUndo.agent).toEqual(liveMain);
  });

  it("still revives a deleted agent whose id carries a .deleted tombstone", async () => {
    await seedLiveFilesOnlyAgents([], ["scout"]);
    const tombstone = agentDeletionTombstonePath("scout");

    const stagingDir = join(tmp, "staging");
    stagePackedAgent(stagingDir, "scout", { id: "scout", identity: { emoji: "\u{1f9ed}" } });

    const applied = await agentApplier.apply(agentEntity("scout", "Scout"), {
      stagingDir,
      resolution: "overwrite",
      includeSecrets: true,
      hold: new RestoreHoldCollector(),
      fsUndo: [],
      fsCleanup: [],
    } as ApplyContext);

    expect(applied).toBe(true);
    expect(existsSync(tombstone)).toBe(false);
    const stored = JSON.parse(readFileSync(agentFilePath("scout"), "utf-8")) as { agent: Record<string, unknown> };
    expect(stored.agent).toMatchObject({ id: "scout", identity: { emoji: "\u{1f9ed}" } });
  });

  it("revives main and clears .deleted beside a different readable agent.json, and undo restores main", async () => {
    const { mainWs, liveMain } = await seedLiveFilesOnlyAgents();
    const tombstone = agentDeletionTombstonePath("main");
    writeFileSync(tombstone, "2026-12-24T00:00:00.000Z\n");

    const baseline = await readConfigFileSnapshotForWrite();
    setRuntimeConfigSnapshot(
      structuredClone(baseline.snapshot.config),
      structuredClone(baseline.snapshot.resolved),
      baseline.writeOptions.expectedConfigSource,
    );

    const changedMain = { ...liveMain, identity: { emoji: "\u{1f98a}" } };
    const stagingDir = join(tmp, "staging");
    stagePackedAgent(stagingDir, "main", changedMain);

    const fsUndo: Array<() => void | Promise<void>> = [];
    const applied = await agentApplier.apply(agentEntity("main", "Main"), {
      stagingDir,
      resolution: "overwrite",
      includeSecrets: true,
      hold: new RestoreHoldCollector(),
      fsUndo,
      fsCleanup: [],
    } as ApplyContext);

    expect(applied).toBe(true);
    expect(existsSync(tombstone)).toBe(false);
    expect(readFileSync(join(mainWs, "SOUL.md"), "utf-8")).toBe("source main\n");
    const stored = JSON.parse(readFileSync(agentFilePath("main"), "utf-8")) as { agent: Record<string, unknown> };
    expect(stored.agent).toEqual(changedMain);

    for (const step of fsUndo.toReversed()) {
      await step();
    }
    const reloaded = reloadConfigFromDisk();
    expect(reloaded.agents?.list?.find((agent) => agent.id === "main")).toMatchObject(liveMain);
    expect(readFileSync(join(mainWs, "SOUL.md"), "utf-8")).toBe("target main\n");
  });

  it("keeps 1p.json and loadConfig() intact after undo in dual mode when main had a .deleted mark", async () => {
    process.env.PLAYER_ONE_AGENT_FILES = "1";
    expect(agentFilesMode()).toBe("dual");
    const mainWs = join(tmp, "workspaces", "main");
    mkdirSync(mainWs, { recursive: true });
    writeFileSync(join(mainWs, "SOUL.md"), "target main\n");

    const liveMain: Record<string, unknown> = {
      id: "main",
      default: true,
      workspace: mainWs,
      subagents: { allowAgents: ["*"] },
      identity: { emoji: "\u{1f916}" },
    };
    const configWithMain: PlayerOneConfig = {
      gateway: { mode: "local" },
      agents: { list: [liveMain as NonNullable<NonNullable<PlayerOneConfig["agents"]>["list"]>[number]] },
    };
    writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH!, `${JSON.stringify(configWithMain, null, 2)}\n`);
    mkdirSync(join(process.env.PLAYER_ONE_STATE_DIR!, "agents", "main"), { recursive: true });
    writeFileSync(agentFilePath("main"), `${JSON.stringify({ schemaVersion: 1, agent: liveMain }, null, 2)}\n`);
    const tombstone = agentDeletionTombstonePath("main");
    writeFileSync(tombstone, "2026-12-24T00:00:00.000Z\n");

    const baseline = await readConfigFileSnapshotForWrite();
    setRuntimeConfigSnapshot(
      structuredClone(baseline.snapshot.config),
      structuredClone(baseline.snapshot.resolved),
      baseline.writeOptions.expectedConfigSource,
    );

    const changedMain = { ...liveMain, identity: { emoji: "\u{1f98a}" } };
    const stagingDir = join(tmp, "staging");
    stagePackedAgent(stagingDir, "main", changedMain);

    const fsUndo: Array<() => void | Promise<void>> = [];
    expect(
      await agentApplier.apply(agentEntity("main", "Main"), {
        stagingDir,
        resolution: "overwrite",
        includeSecrets: true,
        hold: new RestoreHoldCollector(),
        fsUndo,
        fsCleanup: [],
      } as ApplyContext),
    ).toBe(true);
    expect(existsSync(tombstone)).toBe(false);

    for (const step of fsUndo.toReversed()) {
      await step();
    }
    const diskConfig = JSON.parse(readFileSync(process.env.PLAYER_ONE_CONFIG_PATH!, "utf-8")) as PlayerOneConfig;
    expect(diskConfig.agents?.list?.find((agent) => agent.id === "main")).toEqual(liveMain);
    const reloaded = reloadConfigFromDisk();
    expect(reloaded.agents?.list?.find((agent) => agent.id === "main")).toMatchObject(liveMain);
    expect(readFileSync(join(mainWs, "SOUL.md"), "utf-8")).toBe("target main\n");
  });

  it("keeps main intact in loadConfig() after undo when main existed only in 1p.json with no agent.json", async () => {
    const mainWs = join(tmp, "workspaces", "main");
    mkdirSync(mainWs, { recursive: true });
    writeFileSync(join(mainWs, "SOUL.md"), "target main\n");

    const liveMain: Record<string, unknown> = {
      id: "main",
      default: true,
      workspace: mainWs,
      subagents: { allowAgents: ["*"] },
      identity: { emoji: "\u{1f916}" },
    };
    const configWithMain: PlayerOneConfig = {
      gateway: { mode: "local" },
      agents: { list: [liveMain as NonNullable<NonNullable<PlayerOneConfig["agents"]>["list"]>[number]] },
    };
    writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH!, `${JSON.stringify(configWithMain, null, 2)}\n`);
    expect(existsSync(agentFilePath("main"))).toBe(false);

    const baseline = await readConfigFileSnapshotForWrite();
    setRuntimeConfigSnapshot(
      structuredClone(baseline.snapshot.config),
      structuredClone(baseline.snapshot.resolved),
      baseline.writeOptions.expectedConfigSource,
    );

    const stagingDir = join(tmp, "staging");
    stagePackedAgent(stagingDir, "main", liveMain);

    const fsUndo: Array<() => void | Promise<void>> = [];
    const applied = await agentApplier.apply(agentEntity("main", "Main"), {
      stagingDir,
      resolution: "overwrite",
      includeSecrets: true,
      hold: new RestoreHoldCollector(),
      fsUndo,
      fsCleanup: [],
    } as ApplyContext);

    expect(applied).toBe(true);
    const storedAfterApply = JSON.parse(readFileSync(agentFilePath("main"), "utf-8")) as {
      agent: Record<string, unknown>;
    };
    expect(storedAfterApply.agent).toEqual(liveMain);

    for (const step of fsUndo.toReversed()) {
      await step();
    }
    const reloaded = reloadConfigFromDisk();
    expect(reloaded.agents?.list?.find((agent) => agent.id === "main")).toMatchObject(liveMain);
    expect(readFileSync(join(mainWs, "SOUL.md"), "utf-8")).toBe("target main\n");
  });

  it("keeps 1p.json and loadConfig() intact after undo in dual mode when main had no agent.json", async () => {
    process.env.PLAYER_ONE_AGENT_FILES = "1";
    expect(agentFilesMode()).toBe("dual");
    const mainWs = join(tmp, "workspaces", "main");
    mkdirSync(mainWs, { recursive: true });
    writeFileSync(join(mainWs, "SOUL.md"), "target main\n");

    const liveMain: Record<string, unknown> = {
      id: "main",
      default: true,
      workspace: mainWs,
      subagents: { allowAgents: ["*"] },
      identity: { emoji: "\u{1f916}" },
    };
    const configWithMain: PlayerOneConfig = {
      gateway: { mode: "local" },
      agents: { list: [liveMain as NonNullable<NonNullable<PlayerOneConfig["agents"]>["list"]>[number]] },
    };
    writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH!, `${JSON.stringify(configWithMain, null, 2)}\n`);

    const baseline = await readConfigFileSnapshotForWrite();
    setRuntimeConfigSnapshot(
      structuredClone(baseline.snapshot.config),
      structuredClone(baseline.snapshot.resolved),
      baseline.writeOptions.expectedConfigSource,
    );

    const changedMain = { ...liveMain, identity: { emoji: "\u{1f98a}" } };
    const stagingDir = join(tmp, "staging");
    stagePackedAgent(stagingDir, "main", changedMain);

    const fsUndo: Array<() => void | Promise<void>> = [];
    const applied = await agentApplier.apply(agentEntity("main", "Main"), {
      stagingDir,
      resolution: "overwrite",
      includeSecrets: true,
      hold: new RestoreHoldCollector(),
      fsUndo,
      fsCleanup: [],
    } as ApplyContext);

    expect(applied).toBe(true);
    for (const step of fsUndo.toReversed()) {
      await step();
    }
    const diskConfig = JSON.parse(readFileSync(process.env.PLAYER_ONE_CONFIG_PATH!, "utf-8")) as PlayerOneConfig;
    expect(diskConfig.agents?.list?.find((agent) => agent.id === "main")).toEqual(liveMain);
    const reloaded = reloadConfigFromDisk();
    expect(reloaded.agents?.list?.find((agent) => agent.id === "main")).toMatchObject(liveMain);
    expect(readFileSync(join(mainWs, "SOUL.md"), "utf-8")).toBe("target main\n");
  });

  it("repairs damaged agent.json when 1p.json holds main, and undo keeps main intact in loadConfig()", async () => {
    const mainWs = join(tmp, "workspaces", "main");
    mkdirSync(mainWs, { recursive: true });
    writeFileSync(join(mainWs, "SOUL.md"), "target main\n");

    const liveMain: Record<string, unknown> = {
      id: "main",
      default: true,
      workspace: mainWs,
      subagents: { allowAgents: ["*"] },
      identity: { emoji: "\u{1f916}" },
    };
    const configWithMain: PlayerOneConfig = {
      gateway: { mode: "local" },
      agents: { list: [liveMain as NonNullable<NonNullable<PlayerOneConfig["agents"]>["list"]>[number]] },
    };
    writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH!, `${JSON.stringify(configWithMain, null, 2)}\n`);

    mkdirSync(join(process.env.PLAYER_ONE_STATE_DIR!, "agents", "main"), { recursive: true });
    writeFileSync(agentFilePath("main"), "{ damaged agent json\n");

    const baseline = await readConfigFileSnapshotForWrite();
    setRuntimeConfigSnapshot(
      structuredClone(baseline.snapshot.config),
      structuredClone(baseline.snapshot.resolved),
      baseline.writeOptions.expectedConfigSource,
    );

    const stagingDir = join(tmp, "staging");
    stagePackedAgent(stagingDir, "main", liveMain);

    const fsUndo: Array<() => void | Promise<void>> = [];
    const applied = await agentApplier.apply(agentEntity("main", "Main"), {
      stagingDir,
      resolution: "overwrite",
      includeSecrets: true,
      hold: new RestoreHoldCollector(),
      fsUndo,
      fsCleanup: [],
    } as ApplyContext);

    expect(applied).toBe(true);
    expect(readFileSync(join(mainWs, "SOUL.md"), "utf-8")).toBe("source main\n");
    const stored = JSON.parse(readFileSync(agentFilePath("main"), "utf-8")) as { agent: Record<string, unknown> };
    expect(stored.agent).toEqual(liveMain);

    for (const step of fsUndo.toReversed()) {
      await step();
    }
    const reloaded = reloadConfigFromDisk();
    expect(reloaded.agents?.list?.find((agent) => agent.id === "main")).toMatchObject(liveMain);
    expect(readFileSync(join(mainWs, "SOUL.md"), "utf-8")).toBe("target main\n");
  });

  it("keeps 1p.json and loadConfig() intact after undo in dual mode when agent.json was damaged", async () => {
    process.env.PLAYER_ONE_AGENT_FILES = "1";
    expect(agentFilesMode()).toBe("dual");
    const mainWs = join(tmp, "workspaces", "main");
    mkdirSync(mainWs, { recursive: true });
    writeFileSync(join(mainWs, "SOUL.md"), "target main\n");

    const liveMain: Record<string, unknown> = {
      id: "main",
      default: true,
      workspace: mainWs,
      subagents: { allowAgents: ["*"] },
      identity: { emoji: "\u{1f916}" },
    };
    const configWithMain: PlayerOneConfig = {
      gateway: { mode: "local" },
      agents: { list: [liveMain as NonNullable<NonNullable<PlayerOneConfig["agents"]>["list"]>[number]] },
    };
    writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH!, `${JSON.stringify(configWithMain, null, 2)}\n`);
    mkdirSync(join(process.env.PLAYER_ONE_STATE_DIR!, "agents", "main"), { recursive: true });
    writeFileSync(agentFilePath("main"), "{ damaged agent json\n");

    const baseline = await readConfigFileSnapshotForWrite();
    setRuntimeConfigSnapshot(
      structuredClone(baseline.snapshot.config),
      structuredClone(baseline.snapshot.resolved),
      baseline.writeOptions.expectedConfigSource,
    );

    const stagingDir = join(tmp, "staging");
    stagePackedAgent(stagingDir, "main", liveMain);

    const fsUndo: Array<() => void | Promise<void>> = [];
    expect(
      await agentApplier.apply(agentEntity("main", "Main"), {
        stagingDir,
        resolution: "overwrite",
        includeSecrets: true,
        hold: new RestoreHoldCollector(),
        fsUndo,
        fsCleanup: [],
      } as ApplyContext),
    ).toBe(true);

    for (const step of fsUndo.toReversed()) {
      await step();
    }
    const diskConfig = JSON.parse(readFileSync(process.env.PLAYER_ONE_CONFIG_PATH!, "utf-8")) as PlayerOneConfig;
    expect(diskConfig.agents?.list?.find((agent) => agent.id === "main")).toEqual(liveMain);
    const reloaded = reloadConfigFromDisk();
    expect(reloaded.agents?.list?.find((agent) => agent.id === "main")).toMatchObject(liveMain);
  });
});
