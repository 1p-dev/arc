/**
 * The agent config-home paths migration: an agent file that stores its
 * workspace or agentDir under an old config home (~/.openclaw, ~/.easy) gets
 * this build's spelling once, through the agent files' own locked writer,
 * with the file copied to config-backups/ first. Nothing else in the file and
 * no other file changes, a second boot changes nothing, and a backup that
 * cannot be written stops the rewrite.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAgentEntryFile, writeAgentDeletionTombstone } from "../config/agent-files.js";
import { clearConfigCache, clearConfigSnapshotCache, clearRuntimeConfigSnapshot } from "../config/io.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb, getPlayerOneDb } from "../player-one-db/database.js";
import { captureEnv } from "../test-utils/env.js";
import {
  AGENT_CONFIG_HOME_PATHS_MIGRATION_ID,
  AGENT_PATHS_BACKUP_DIRNAME,
  AGENT_PATHS_BACKUP_PREFIX,
  AGENT_PATHS_BACKUP_RETENTION_DAYS,
  AGENT_PATHS_PER_BOOT,
  migration,
  rewriteLegacyAgentConfigHomePaths,
} from "./2026-10-15-agent-config-home-paths.js";
import {
  PLAYER_ONE_MIGRATIONS,
  playerOneMigrationMarkerKey,
  preparePlayerOneMigrations,
  runPlayerOneMigrations,
} from "./index.js";
import type { PlayerOneMigrationLogger } from "./types.js";

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
const envKeys = [
  "HOME",
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_CONFIG_PATH",
  "PLAYER_ONE_DISABLE_CONFIG_CACHE",
  "PLAYER_ONE_AGENT_FILES",
  "PLAYER_ONE_HOME",
  "PLAYER_ONE_CONFIG_DIR",
  "PLAYER_ONE_TEST_FAST",
];

let envSnapshot: ReturnType<typeof captureEnv>;
let root: string;
let home: string;
let stateDir: string;
let configPath: string;
let lines: string[];
const log: PlayerOneMigrationLogger = {
  info: (line) => lines.push(line),
  warn: (line) => lines.push(`warn: ${line}`),
};
const NOW = new Date("2026-10-15T08:00:00.000Z");

const configHome = () => path.join(home, ".1p");
const oldHome = (name = ".openclaw") => path.join(home, name);
const agentFile = (id: string) => path.join(stateDir, "agents", id, "agent.json");
const serialise = (agent: Record<string, unknown>) => `${JSON.stringify({ schemaVersion: 1, agent }, null, 2)}\n`;
const writeAgent = (agent: Record<string, unknown>) => {
  const file = agentFile(String(agent.id));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, serialise(agent), { mode: 0o600 });
};
const rawAgent = (id: string) =>
  (JSON.parse(fs.readFileSync(agentFile(id), "utf8")) as { agent: Record<string, unknown> }).agent;
const writeConfig = (value: unknown) => fs.writeFileSync(configPath, `${JSON.stringify(value, null, 2)}\n`);
const backups = () => {
  const dir = path.join(stateDir, AGENT_PATHS_BACKUP_DIRNAME);
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.startsWith(AGENT_PATHS_BACKUP_PREFIX)) : [];
};
type Saved = {
  migration: string;
  createdAt: string;
  agents: Record<string, Array<{ agent: unknown; raw: string; savedAt: string; file: string }>>;
};
const readBackup = (name: string) =>
  JSON.parse(fs.readFileSync(path.join(stateDir, AGENT_PATHS_BACKUP_DIRNAME, name), "utf8")) as Saved;
const marked = () =>
  getPlayerOneDb()
    .prepare("SELECT 1 FROM player_one_meta WHERE key = ?")
    .get(playerOneMigrationMarkerKey(AGENT_CONFIG_HOME_PATHS_MIGRATION_ID)) !== undefined;

const step = (now = NOW) =>
  rewriteLegacyAgentConfigHomePaths({
    configPath,
    bootRoot: JSON.parse(fs.readFileSync(configPath, "utf8")) as unknown,
    logger: log,
    now: () => now,
  });

/** The boot as `server.impl.ts` runs it: the rewrite step, then the runner with its preparation. */
async function boot(now = NOW) {
  const result = await step(now);
  clearConfigSnapshotCache();
  const prepared = await preparePlayerOneMigrations({ migrations: [migration], log });
  const summary = runPlayerOneMigrations({ migrations: [migration], log, prepared });
  return { step: result, outcome: summary.results[0]?.outcome };
}

function setUp(params: { stateUnderConfigHome: boolean; agentFiles?: string }) {
  home = path.join(root, "home");
  // Bare metal: the state dir is the config home. A container: they differ.
  stateDir = params.stateUnderConfigHome ? configHome() : path.join(root, "data", "state");
  configPath = path.join(stateDir, "1p.json");
  fs.mkdirSync(stateDir, { recursive: true });
  process.env.HOME = home;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.PLAYER_ONE_DISABLE_CONFIG_CACHE = "1";
  process.env.PLAYER_ONE_AGENT_FILES = params.agentFiles ?? "only";
  writeConfig({});
}

beforeEach(() => {
  envSnapshot = captureEnv(envKeys);
  for (const key of envKeys) {
    delete process.env[key];
  }
  root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-config-home-paths-"));
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  clearConfigSnapshotCache();
  closePlayerOneDb();
  claimGatewayProcessOwnership();
  lines = [];
});

afterEach(() => {
  delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
  closePlayerOneDb();
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  clearConfigSnapshotCache();
  envSnapshot.restore();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the agent config-home paths migration", () => {
  it("is registered with the common runner", () => {
    expect(PLAYER_ONE_MIGRATIONS.map((entry) => entry.id)).toContain(AGENT_CONFIG_HOME_PATHS_MIGRATION_ID);
  });

  it("rewrites an agent file's two paths and nothing else, backs the file up and marks itself", async () => {
    setUp({ stateUnderConfigHome: true });
    const before = {
      id: "main",
      name: "Main",
      workspace: path.join(oldHome(), "workspaces", "main"),
      skills: ["a", "b"],
      agentDir: "~/.easy/agents/main",
    };
    writeAgent(before);

    const result = await boot();

    expect(result).toEqual({ step: "rewritten", outcome: "adopted" });
    // Byte for byte the old file with the two values replaced, in its own key order.
    expect(fs.readFileSync(agentFile("main"), "utf8")).toBe(
      serialise({ ...before, workspace: path.join(configHome(), "workspaces", "main"), agentDir: "~/.1p/agents/main" }),
    );
    expect((fs.statSync(agentFile("main")).mode & 0o777).toString(8)).toBe("600");
    const [backup] = backups();
    expect(backup).toBe(`${AGENT_PATHS_BACKUP_PREFIX}2026-10-15.json`);
    const saved = readBackup(backup);
    expect(saved.migration).toBe(AGENT_CONFIG_HOME_PATHS_MIGRATION_ID);
    expect(saved.agents.main).toHaveLength(1);
    expect(saved.agents.main[0].raw).toBe(serialise(before));
    expect(saved.agents.main[0].agent).toEqual(before);
    expect((fs.statSync(path.join(stateDir, AGENT_PATHS_BACKUP_DIRNAME, backup)).mode & 0o777).toString(8)).toBe("600");
    expect(marked()).toBe(true);
    expect(lines.some((line) => line.includes("1 agent file(s)") && line.includes(backup))).toBe(true);
  });

  it("keeps every other field of a rich entry exactly as stored, an array setupCommand included", async () => {
    setUp({ stateUnderConfigHome: true });
    const before = {
      id: "main",
      name: "Main",
      workspace: path.join(oldHome(), "workspaces", "main"),
      identity: { name: "Mai", avatar: path.join(oldHome(), "workspaces", "main", "avatar.png") },
      sandbox: { docker: { setupCommand: ["apt-get update", "apt-get install -y jq"] } },
      skills: ["writing-style"],
      tools: { allow: ["read", "exec"] },
    };
    writeAgent(before);

    expect((await boot()).step).toBe("rewritten");

    expect(fs.readFileSync(agentFile("main"), "utf8")).toBe(
      serialise({ ...before, workspace: path.join(configHome(), "workspaces", "main") }),
    );
  });

  it("leaves a path not under an old home, and every agent without one, byte for byte as it was", async () => {
    setUp({ stateUnderConfigHome: true });
    writeAgent({ id: "main", name: "Main", workspace: path.join(oldHome(), "workspaces", "main") });
    writeAgent({ id: "elsewhere", name: "Elsewhere", workspace: "/srv/projects/.openclaw/notes" });
    writeAgent({ id: "other-home", name: "Other", workspace: "/home/someone-else/.openclaw/workspaces/x" });
    writeAgent({ id: "lookalike", name: "Lookalike", workspace: path.join(home, ".openclawx", "w") });
    writeAgent({ id: "plain", name: "Plain" });
    const untouched = ["elsewhere", "other-home", "lookalike", "plain"].map(
      (id) => [id, fs.readFileSync(agentFile(id))] as const,
    );

    await boot();

    for (const [id, bytes] of untouched) {
      expect(fs.readFileSync(agentFile(id)).equals(bytes), id).toBe(true);
    }
    expect(Object.keys(readBackup(backups()[0]).agents)).toEqual(["main"]);
  });

  it("changes nothing on a second boot", async () => {
    setUp({ stateUnderConfigHome: true });
    writeAgent({ id: "main", name: "Main", workspace: path.join(oldHome(), "workspaces", "main") });
    await boot();
    const after = fs.readFileSync(agentFile("main"));
    const configAfter = fs.readFileSync(configPath);
    const backupsAfter = backups();
    lines = [];

    expect(await boot()).toEqual({ step: "migrated-before", outcome: "already-marked" });
    expect(fs.readFileSync(agentFile("main")).equals(after)).toBe(true);
    expect(fs.readFileSync(configPath).equals(configAfter)).toBe(true);
    expect(backups()).toEqual(backupsAfter);
    expect(lines).toEqual([]);
  });

  it("never writes the config root or stages its agents.list, in files-only or dual mode", async () => {
    for (const mode of ["only", "1"]) {
      fs.rmSync(root, { recursive: true, force: true });
      fs.mkdirSync(root, { recursive: true });
      closePlayerOneDb();
      setUp({ stateUnderConfigHome: true, agentFiles: mode });
      writeAgent({ id: "main", name: "Main (renamed)", workspace: path.join(oldHome(), "workspaces", "main") });
      writeAgent({ id: "voice", name: "Voice", workspace: path.join(configHome(), "workspaces", "voice") });
      const voice = fs.readFileSync(agentFile("voice"));
      writeConfig({
        broadcast: { "+15550001": ["main", "voice"] },
        agents: {
          defaults: { workspace: path.join(oldHome(), "workspace") },
          list: [
            { id: "main", name: "Main (old)", workspace: path.join(oldHome(), "workspaces", "main") },
            { id: "root-only", name: "Root only", workspace: path.join(oldHome(), "workspaces", "root-only") },
          ],
        },
      });
      const rootBytes = fs.readFileSync(configPath);
      lines = [];

      expect(await step(), mode).toBe("rewritten");

      expect(fs.readFileSync(configPath).equals(rootBytes), mode).toBe(true);
      expect(rawAgent("main"), mode).toEqual({
        id: "main",
        name: "Main (renamed)",
        workspace: path.join(configHome(), "workspaces", "main"),
      });
      expect(fs.readFileSync(agentFile("voice")).equals(voice), mode).toBe(true);
      expect(fs.existsSync(agentFile("root-only")), mode).toBe(false);
      expect(
        lines.some((line) => line.includes("the config's agents block still names an old config home")),
        mode,
      ).toBe(true);
    }
  });

  it("marks itself when only the config root names an old home, leaving the root to the read shim", async () => {
    setUp({ stateUnderConfigHome: true });
    writeConfig({ agents: { defaults: { workspace: path.join(oldHome(".easy"), "workspace") } } });
    const rootBytes = fs.readFileSync(configPath);

    expect(await boot()).toEqual({ step: "absent", outcome: "adopted" });
    expect(fs.readFileSync(configPath).equals(rootBytes)).toBe(true);
    expect(backups()).toEqual([]);
  });

  it("writes nothing when the backup cannot be written, and tries again on the next boot", async () => {
    setUp({ stateUnderConfigHome: true });
    writeAgent({ id: "main", name: "Main", workspace: path.join(oldHome(), "workspaces", "main") });
    const bytes = fs.readFileSync(agentFile("main"));
    // A file where the backup directory should be: the copy cannot be made.
    fs.writeFileSync(path.join(stateDir, AGENT_PATHS_BACKUP_DIRNAME), "not a directory");

    expect(await boot()).toEqual({ step: "failed", outcome: "failed" });
    expect(fs.readFileSync(agentFile("main")).equals(bytes)).toBe(true);
    expect(marked()).toBe(false);
    expect(lines.some((line) => line.startsWith("warn: gateway: could not rewrite the agent paths"))).toBe(true);

    fs.rmSync(path.join(stateDir, AGENT_PATHS_BACKUP_DIRNAME));
    expect(await boot()).toEqual({ step: "rewritten", outcome: "adopted" });
    expect(rawAgent("main").workspace).toBe(path.join(configHome(), "workspaces", "main"));
  });

  it("in a container, reads the files from the state dir and maps paths against the config home", async () => {
    setUp({ stateUnderConfigHome: false });
    const stateAgentDir = path.join(stateDir, "agents", "main");
    writeAgent({
      id: "main",
      name: "Main",
      workspace: path.join(oldHome(), "workspaces", "main"),
      agentDir: stateAgentDir,
    });

    expect(await boot()).toEqual({ step: "rewritten", outcome: "adopted" });
    expect(rawAgent("main").workspace).toBe(path.join(configHome(), "workspaces", "main"));
    // A path under the state dir is not under an old config home: left as it is.
    expect(rawAgent("main").agentDir).toBe(stateAgentDir);
    expect(backups()).toHaveLength(1);
  });

  it("marks a fresh install without writing anything", async () => {
    setUp({ stateUnderConfigHome: true });
    writeAgent({ id: "main", name: "Main", workspace: path.join(configHome(), "workspaces", "main") });
    const bytes = fs.readFileSync(agentFile("main"));

    expect(await boot()).toEqual({ step: "absent", outcome: "adopted" });
    expect(fs.readFileSync(agentFile("main")).equals(bytes)).toBe(true);
    expect(backups()).toEqual([]);
    expect(marked()).toBe(true);
  });

  it("leaves a tombstoned agent file alone, and it does not hold the marker back", async () => {
    setUp({ stateUnderConfigHome: true });
    writeAgent({ id: "gone", name: "Gone", workspace: path.join(oldHome(), "workspaces", "gone") });
    writeAgentDeletionTombstone("gone");
    const bytes = fs.readFileSync(agentFile("gone"));

    expect(await boot()).toEqual({ step: "absent", outcome: "adopted" });
    expect(fs.readFileSync(agentFile("gone")).equals(bytes)).toBe(true);
    expect(backups()).toEqual([]);
  });

  it("outside agent-files mode, touches no agent file", async () => {
    setUp({ stateUnderConfigHome: true, agentFiles: "off" });
    writeAgent({ id: "main", name: "Main", workspace: path.join(oldHome(), "workspaces", "main") });
    const bytes = fs.readFileSync(agentFile("main"));

    expect(await boot()).toEqual({ step: "absent", outcome: "adopted" });
    expect(fs.readFileSync(agentFile("main")).equals(bytes)).toBe(true);
  });

  it("does nothing outside the gateway process", async () => {
    setUp({ stateUnderConfigHome: true });
    writeAgent({ id: "main", name: "Main", workspace: path.join(oldHome(), "workspaces", "main") });
    const bytes = fs.readFileSync(agentFile("main"));
    delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];

    expect(await step()).toBe("absent");
    expect(fs.readFileSync(agentFile("main")).equals(bytes)).toBe(true);
    expect(backups()).toEqual([]);
  });

  it("keeps one backup file a day with every distinct earlier version, and never overwrites one", async () => {
    setUp({ stateUnderConfigHome: true });
    const first = { id: "main", name: "Main", workspace: path.join(oldHome(), "workspaces", "main") };
    writeAgent(first);
    expect(await step(new Date("2026-10-15T01:00:00.000Z"))).toBe("rewritten");
    // Later the same day, before the runner has marked it: another agent with
    // an old path, and the first stored under an old home again.
    const second = { id: "other", name: "Other", agentDir: path.join(oldHome(".easy"), "agents", "other") };
    writeAgent(second);
    const again = { ...first, workspace: path.join(oldHome(".easy"), "workspaces", "main") };
    writeAgent(again);

    expect(await step(new Date("2026-10-15T02:00:00.000Z"))).toBe("rewritten");

    expect(backups()).toEqual([`${AGENT_PATHS_BACKUP_PREFIX}2026-10-15.json`]);
    const saved = readBackup(backups()[0]);
    expect(saved.createdAt).toBe("2026-10-15T01:00:00.000Z");
    expect(saved.agents.main.map((version) => version.agent)).toEqual([first, again]);
    expect(saved.agents.other.map((version) => version.agent)).toEqual([second]);
    expect(rawAgent("main").workspace).toBe(path.join(configHome(), "workspaces", "main"));
    expect(rawAgent("other").agentDir).toBe(path.join(configHome(), "agents", "other"));
  });

  it("warns about an old home that is a separate directory and stores what the gateway already serves", async () => {
    setUp({ stateUnderConfigHome: true });
    fs.mkdirSync(path.join(oldHome(), "workspaces", "main"), { recursive: true });
    writeAgent({ id: "main", name: "Main", workspace: path.join(oldHome(), "workspaces", "main") });
    const served = readAgentEntryFile("main")?.workspace;

    expect(await boot()).toEqual({ step: "rewritten", outcome: "adopted" });
    expect(rawAgent("main").workspace).toBe(served);
    expect(lines.some((line) => line.startsWith(`warn: gateway: ${oldHome()} is a separate directory`))).toBe(true);
  });

  it("rewrites under an old home that is a link to the config home, without a warning", async () => {
    setUp({ stateUnderConfigHome: true });
    fs.symlinkSync(".1p", oldHome());
    writeAgent({ id: "main", name: "Main", workspace: path.join(oldHome(), "workspaces", "main") });

    expect(await boot()).toEqual({ step: "rewritten", outcome: "adopted" });
    expect(rawAgent("main").workspace).toBe(path.join(configHome(), "workspaces", "main"));
    expect(lines.some((line) => line.includes("is a separate directory"))).toBe(false);
  });

  it("removes its backups older than the retention window at every boot, and nothing else", async () => {
    setUp({ stateUnderConfigHome: true });
    const dir = path.join(stateDir, AGENT_PATHS_BACKUP_DIRNAME);
    fs.mkdirSync(dir, { recursive: true });
    const old = `${AGENT_PATHS_BACKUP_PREFIX}2026-08-01.json`;
    const recent = `${AGENT_PATHS_BACKUP_PREFIX}2026-10-01.json`;
    const odd = `${AGENT_PATHS_BACKUP_PREFIX}notes.json`;
    for (const name of [old, recent, "1p.json.bak", odd]) {
      fs.writeFileSync(path.join(dir, name), "{}");
    }
    // Before the marker, and with an agent still pending.
    writeAgent({ id: "main", name: "Main", workspace: path.join(oldHome(), "workspaces", "main") });

    expect(await step()).toBe("rewritten");

    expect(fs.readdirSync(dir).toSorted()).toEqual(
      ["1p.json.bak", recent, `${AGENT_PATHS_BACKUP_PREFIX}2026-10-15.json`, odd].toSorted(),
    );
    expect(lines.some((line) => line.includes(`removed ${old}`))).toBe(true);
    expect(AGENT_PATHS_BACKUP_RETENTION_DAYS).toBe(30);
  });

  it("rewrites an agent whose id is a property of Object.prototype", async () => {
    setUp({ stateUnderConfigHome: true });
    const before = { id: "constructor", name: "Constructor", workspace: path.join(oldHome(), "workspaces", "c") };
    writeAgent(before);

    expect(await boot()).toEqual({ step: "rewritten", outcome: "adopted" });
    expect(rawAgent("constructor").workspace).toBe(path.join(configHome(), "workspaces", "c"));
    const saved = readBackup(backups()[0]);
    expect(Object.hasOwn(saved.agents, "constructor")).toBe(true);
    const versions = Object.entries(saved.agents).find(([id]) => id === "constructor")?.[1];
    expect(versions?.[0]?.agent).toEqual(before);
  });

  it("rewrites at most a batch of files per boot, and marks itself once the last batch is done", async () => {
    setUp({ stateUnderConfigHome: true });
    const total = AGENT_PATHS_PER_BOOT + 5;
    const ids = Array.from({ length: total }, (_, index) => `agent-${String(index).padStart(3, "0")}`);
    for (const id of ids) {
      writeAgent({ id, name: id, workspace: path.join(oldHome(), "workspaces", id) });
    }
    const stillOld = () => ids.filter((id) => String(rawAgent(id).workspace).includes("/.openclaw/")).length;

    expect(await boot()).toEqual({ step: "rewritten", outcome: "failed" });
    expect(stillOld()).toBe(5);
    expect(marked()).toBe(false);

    expect(await boot()).toEqual({ step: "rewritten", outcome: "adopted" });
    expect(stillOld()).toBe(0);
    expect(marked()).toBe(true);
    expect(Object.keys(readBackup(backups()[0]).agents)).toHaveLength(total);
  });

  it("serves the same paths before and after: the read shim and the rewrite agree", async () => {
    setUp({ stateUnderConfigHome: true });
    writeAgent({ id: "main", name: "Main", workspace: path.join(oldHome(), "workspaces", "main") });
    const served = readAgentEntryFile("main")?.workspace;

    await boot();

    expect(readAgentEntryFile("main")?.workspace).toBe(served);
    expect(rawAgent("main").workspace).toBe(served);
  });
});

describe("the boot order", () => {
  it("runs the rewrite after the agent-files and xAI steps and before the config is read for writing", () => {
    const source = fs.readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "gateway", "server.impl.ts"),
      "utf8",
    );
    const at = (needle: string) => {
      const index = source.indexOf(needle);
      expect(index, needle).toBeGreaterThan(-1);
      return index;
    };
    const agentFiles = at("await migrateAgentsListToFiles(");
    const xai = at("await clearXaiSetupDefaultApiFromConfig(");
    const rewrite = at("await rewriteLegacyAgentConfigHomePaths(");
    const firstWriteRead = at("const initialConfigRead = await readConfigFileSnapshotForWrite()");
    expect(agentFiles).toBeLessThan(xai);
    expect(xai).toBeLessThan(rewrite);
    expect(rewrite).toBeLessThan(firstWriteRead);
  });
});
