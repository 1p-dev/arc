import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentApplier, type ApplyContext } from "../../runtime/src/backup/apply.js";
import type { ManifestEntity } from "../../runtime/src/backup/manifest.js";
import { mutateConfigFile } from "../../runtime/src/config/mutate.js";
// mutateConfigFile hands the mutator a Record<string, any>, so the roster entry
// needs its type named here to be checked at all.
import type { AgentConfig } from "../../runtime/src/config/types.agents.js";

let root: string;
let configPath: string;
let agentPath: string;
let stagingDir: string;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "backup-config-rollback-"));
  configPath = path.join(root, "1p.json");
  agentPath = path.join(root, "agents", "work", "agent.json");
  stagingDir = path.join(root, "staging");
  for (const key of [
    "PLAYER_ONE_AGENT_FILES",
    "PLAYER_ONE_CONFIG_PATH",
    "PLAYER_ONE_DISABLE_CONFIG_CACHE",
    "PLAYER_ONE_STATE_DIR",
    "WORKSPACE_BASE_PATH",
  ]) {
    savedEnv[key] = process.env[key];
  }
  process.env.PLAYER_ONE_AGENT_FILES = "only";
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.PLAYER_ONE_DISABLE_CONFIG_CACHE = "1";
  process.env.PLAYER_ONE_STATE_DIR = root;
  // Where an applied agent's new folder goes: this run's, never the machine's.
  process.env.WORKSPACE_BASE_PATH = path.join(root, "workspaces");
  fs.mkdirSync(path.dirname(agentPath), { recursive: true });
  // The existing agent's folder is on disk, so applying over it touches only
  // its roster entry: the one undo the first two cases run. A folder the apply
  // has to create registers an undo of its own (the newcomer case below).
  fs.mkdirSync(path.join(root, "workspace-work"), { recursive: true });
  fs.mkdirSync(path.join(stagingDir, "agents", "work"), { recursive: true });
  fs.writeFileSync(configPath, '{"logging":{"level":"info"}}\n', "utf8");
  fs.writeFileSync(
    agentPath,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        agent: { id: "work", name: "Initial", workspace: path.join(root, "workspace-work") },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(stagingDir, "agents", "work", "config.json"),
    `${JSON.stringify({ id: "work", name: "Imported" }, null, 2)}\n`,
    "utf8",
  );
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

describe("backup config rollback", () => {
  it("restores the exact prior target while preserving unrelated later changes", async () => {
    const originalTarget = fs.readFileSync(agentPath, "utf8");
    const fsUndo: NonNullable<ApplyContext["fsUndo"]> = [];
    const entity: ManifestEntity = {
      type: "agent",
      id: "work",
      name: "Imported",
      path: "agents/work/config.json",
      sha256: "fixture",
      bytes: 1,
      deps: [],
      partNumber: 1,
    };

    await agentApplier.apply(entity, {
      stagingDir,
      resolution: "overwrite",
      includeSecrets: true,
      fsUndo,
    });
    expect(fsUndo).toHaveLength(1);

    const siblingPath = path.join(root, "agents", "sibling", "agent.json");
    await mutateConfigFile(
      (fresh) => {
        fresh.agents ??= {};
        fresh.agents.list ??= [];
        fresh.agents.list.push({ id: "sibling", name: "Later Sibling" });
        fresh.logging = { level: "debug" };
        return true;
      },
      { label: "backup-rollback-unrelated-winner", agentFileReviveIds: ["sibling"] },
    );
    const siblingAfterWinner = fs.readFileSync(siblingPath, "utf8");

    await fsUndo[0]!();

    expect(fs.readFileSync(agentPath, "utf8")).toBe(originalTarget);
    expect(fs.readFileSync(siblingPath, "utf8")).toBe(siblingAfterWinner);
    expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toMatchObject({
      logging: { level: "debug" },
    });
    expect(fs.existsSync(path.join(root, "agents", "work", ".deleted"))).toBe(false);
  });

  it("refuses to overwrite a config or agent mutation that lands after apply", async () => {
    const fsUndo: NonNullable<ApplyContext["fsUndo"]> = [];
    const entity: ManifestEntity = {
      type: "agent",
      id: "work",
      name: "Imported",
      path: "agents/work/config.json",
      sha256: "fixture",
      bytes: 1,
      deps: [],
      partNumber: 1,
    };

    await agentApplier.apply(entity, {
      stagingDir,
      resolution: "overwrite",
      includeSecrets: true,
      fsUndo,
    });
    expect(fsUndo).toHaveLength(1);

    await mutateConfigFile(
      (fresh) => {
        const agent = fresh.agents?.list?.find((entry: AgentConfig) => entry.id === "work");
        if (!agent) throw new Error("fixture agent missing after backup apply");
        agent.name = "External Winner";
        agent.model = "winner/model";
        fresh.logging = { level: "debug" };
        return true;
      },
      { label: "backup-rollback-concurrent-winner" },
    );
    const concurrentRoot = fs.readFileSync(configPath, "utf8");
    const concurrentAgent = fs.readFileSync(agentPath, "utf8");

    await expect(fsUndo[0]!()).rejects.toThrow(/changed after backup apply|newer state/iu);

    expect(fs.readFileSync(configPath, "utf8")).toBe(concurrentRoot);
    expect(fs.readFileSync(agentPath, "utf8")).toBe(concurrentAgent);
    expect(JSON.parse(concurrentRoot)).toMatchObject({ logging: { level: "debug" } });
    expect(JSON.parse(concurrentAgent)).toMatchObject({
      agent: { id: "work", name: "External Winner", model: "winner/model" },
    });
  });

  it("rolls back a newly applied id through an explicit deletion tombstone", async () => {
    const id = "newcomer";
    fs.mkdirSync(path.join(stagingDir, "agents", id), { recursive: true });
    fs.writeFileSync(
      path.join(stagingDir, "agents", id, "config.json"),
      `${JSON.stringify({ id, name: "Imported New Agent" }, null, 2)}\n`,
      "utf8",
    );
    const fsUndo: NonNullable<ApplyContext["fsUndo"]> = [];
    const entity: ManifestEntity = {
      type: "agent",
      id,
      name: "Imported New Agent",
      path: `agents/${id}/config.json`,
      sha256: "fixture",
      bytes: 1,
      deps: [],
      partNumber: 1,
    };

    await agentApplier.apply(entity, {
      stagingDir,
      resolution: "overwrite",
      includeSecrets: true,
      fsUndo,
    });
    const newAgentPath = path.join(root, "agents", id, "agent.json");
    expect(fs.existsSync(newAgentPath)).toBe(true);
    const newWorkspace = (JSON.parse(fs.readFileSync(newAgentPath, "utf8")) as { agent: { workspace: string } })
      .agent.workspace;
    expect(path.dirname(newWorkspace)).toBe(path.join(root, "workspaces"));
    expect(fs.statSync(newWorkspace).isDirectory()).toBe(true);
    // The roster entry, then the empty folder the archive carried no files for
    // (9e8118c0de); the import unwinds them in reverse, as import-run.ts does.
    expect(fsUndo).toHaveLength(2);

    for (const undo of fsUndo.toReversed()) {
      await undo();
    }

    expect(fs.existsSync(newAgentPath)).toBe(false);
    expect(fs.existsSync(newWorkspace)).toBe(false);
    expect(fs.readFileSync(path.join(root, "agents", id, ".deleted"), "utf8")).toMatch(
      /^\d{4}-\d{2}-\d{2}T/u,
    );
  });
});
