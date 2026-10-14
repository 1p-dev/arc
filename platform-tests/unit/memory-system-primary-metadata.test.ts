import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let stateDir: string;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-primary-"));
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "FOLD_URL", "FOLD_TOKEN"]) {
    savedEnv[key] = process.env[key];
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "missing-1p.json");
  delete process.env.FOLD_URL;
  delete process.env.FOLD_TOKEN;

  const { setOrchestrationDbPathForTests: setDbPathForTests } = await import("../../runtime/src/player-one-db/orchestration-store.js");
  setDbPathForTests(path.join(stateDir, "orchestration.db"));
});

afterAll(async () => {
  const { closeOrchestrationDb: closeDb, setOrchestrationDbPathForTests: setDbPathForTests } = await import("../../runtime/src/player-one-db/orchestration-store.js");
  closeDb();
  setDbPathForTests(null);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function seedAgentWorkspace(
  db: DatabaseSync,
  agentId: string,
  localPath: string,
): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO workspaces
       (id, slug, name, localPath, isDefault, isManual, isPinned,
        createdAt, updatedAt, agentId, kind)
     VALUES (?, ?, ?, ?, 0, 0, 0, ?, ?, ?, 'agent')`,
  ).run(`ws-${agentId}`, agentId, agentId, localPath, now, now, agentId);
}

function seedContracts(systemRoot: string, owner: string): void {
  fs.mkdirSync(path.join(systemRoot, "system"), { recursive: true });
  fs.mkdirSync(path.join(systemRoot, "memory", "inbox"), { recursive: true });
  fs.writeFileSync(path.join(systemRoot, "README.md"), "# Test memory\n\nPurpose.\n");
  fs.writeFileSync(path.join(systemRoot, "READ.md"), "read\n");
  fs.writeFileSync(path.join(systemRoot, "WRITE.md"), "write\n");
  fs.writeFileSync(
    path.join(systemRoot, "system", "access.json"),
    JSON.stringify({
      audience: "internal",
      owners: [owner],
      agents: {
        "*": { r: false, w: false, s: false },
        [owner]: { r: true, w: true, s: true },
      },
    }, null, 2) + "\n",
  );
}

describe("primary-agent Memory Space metadata", () => {
  it("backfills only exact roots and one unambiguous core alias", async () => {
    const { getOrchestrationDb: getDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");
    const {
      backfillPrimaryAgentMemoryMetadata,
      getMemorySystem,
      getPrimaryAgentMemorySystem,
      listPrimaryAgentMemorySystems,
      readSettings,
      registerMemorySystem,
      writeSettings,
    } = await import("../../runtime/src/knowledge/memory-systems.js");
    const db = getDb();

    const alphaWorkspace = path.join(stateDir, "agent-alpha");
    seedAgentWorkspace(db, "alpha", alphaWorkspace);
    const alphaRoot = path.join(alphaWorkspace, "memory");
    seedContracts(alphaRoot, "alpha");
    writeSettings(alphaRoot, {
      sleep: { threshold_files: 7, threshold_minutes: 45, enabled: true },
      memory_write_skill: "memory-style-agent-history",
      zones: [{ path: "inbox", policy: "curated" }],
      space_kind: "shared",
      owner_agent_id: null,
    });
    registerMemorySystem({
      slug: "alpha-history",
      workspace_path: alphaWorkspace,
      system_root: alphaRoot,
    });

    const coordinatorRoot = path.join(stateDir, "legacy-coordinator-memory");
    seedContracts(coordinatorRoot, "coordinator");
    registerMemorySystem({
      slug: "coordinator-mem",
      workspace_path: coordinatorRoot,
      system_root: coordinatorRoot,
    });

    for (const slug of ["main-mem", "engram"]) {
      const root = path.join(stateDir, `ambiguous-${slug}`);
      seedContracts(root, "main");
      registerMemorySystem({ slug, workspace_path: root, system_root: root });
    }

    const ordinaryRoot = path.join(stateDir, "shared-owned-memory");
    seedContracts(ordinaryRoot, "alpha");
    registerMemorySystem({
      slug: "shared-owned-memory",
      workspace_path: ordinaryRoot,
      system_root: ordinaryRoot,
    });

    expect(backfillPrimaryAgentMemoryMetadata()).toEqual([
      {
        slug: "alpha-history",
        owner_agent_id: "alpha",
        matched_by: "agent-workspace-root",
      },
      {
        slug: "coordinator-mem",
        owner_agent_id: "coordinator",
        matched_by: "core-alias",
      },
    ]);

    expect(getPrimaryAgentMemorySystem("alpha")?.slug).toBe("alpha-history");
    expect(listPrimaryAgentMemorySystems().map((row) => row.slug).sort()).toEqual([
      "alpha-history",
      "coordinator-mem",
    ]);
    expect(getMemorySystem("main-mem")?.space_kind).toBe("shared");
    expect(getMemorySystem("engram")?.space_kind).toBe("shared");
    expect(getMemorySystem("shared-owned-memory")?.space_kind).toBe("shared");
    expect(readSettings(alphaRoot)).toMatchObject({
      sleep: { threshold_files: 7, threshold_minutes: 45, enabled: true },
      memory_write_skill: "memory-style-agent-history",
      space_kind: "agent",
      owner_agent_id: "alpha",
    });

    registerMemorySystem({
      slug: "alpha-history",
      workspace_path: alphaWorkspace,
      system_root: alphaRoot,
    });
    expect(getMemorySystem("alpha-history")).toMatchObject({
      space_kind: "agent",
      owner_agent_id: "alpha",
    });
    expect(backfillPrimaryAgentMemoryMetadata()).toEqual([]);

    const duplicateRoot = path.join(stateDir, "duplicate-alpha-primary");
    seedContracts(duplicateRoot, "alpha");
    writeSettings(duplicateRoot, {
      sleep: { threshold_files: 10, threshold_minutes: 60, enabled: true },
      memory_write_skill: null,
      zones: null,
      space_kind: "agent",
      owner_agent_id: "alpha",
    });
    expect(() => registerMemorySystem({
      slug: "duplicate-alpha-primary",
      workspace_path: duplicateRoot,
      system_root: duplicateRoot,
    })).toThrow(/UNIQUE constraint failed/i);
  });

  it("marks only the first owner-agent memory as primary during creation", async () => {
    const { getOrchestrationDb: getDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");
    const { getMemorySystem, readSettings } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { getGlobalMemoryConnection, listProjectsForEntity } = await import("player-one/plugin-sdk/projects");
    const { createMemorySystemCreateTool } = await import("../../runtime/src/knowledge/memory-system-create.js");

    const betaWorkspace = path.join(stateDir, "agent-beta");
    seedAgentWorkspace(getDb(), "beta", betaWorkspace);
    const result = await createMemorySystemCreateTool().execute("test", {
      slug: "beta-memory",
      owner_agent: "beta",
      audience: "internal",
      title: "Beta memory",
      readme: "# Beta memory\n\nPurpose.",
      read: "read rules",
      write: "write rules",
      settings: {
        space_kind: "shared",
        owner_agent_id: null,
      },
    }) as { status?: string };

    expect(result.status).toBe("ok");
    const root = path.join(betaWorkspace, "memory");
    expect(getMemorySystem("beta-memory")).toMatchObject({
      system_root: root,
      space_kind: "agent",
      owner_agent_id: "beta",
    });
    expect(readSettings(root)).toMatchObject({
      space_kind: "agent",
      owner_agent_id: "beta",
    });
    expect(listProjectsForEntity("memory", "beta-memory")).toEqual([]);
    expect(getGlobalMemoryConnection("beta-memory")).toBeNull();
  });
});
