import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// #702 -- a forged worker could not be given a primary Memory Space.
//
// `memory_system_create` used to decide whether an agent already held a primary
// by asking the DISK (`existsSync(<agent-ws>/memory)`) rather than the registry,
// which is the one place that knows. A folder left at that path -- by an agent
// of the same name that was deleted, or by a create that wrote the scaffold and
// failed before registering -- made the request fall through to the shared home,
// where an owner is refused with `shared_owner_not_allowed`: a claim about a
// primary that had never been registered. Nothing could recover it. The rescan
// walks `<ws>/memories/<slug>` and never `<ws>/memory`, `repair_defaults` only
// provisions the core agents, and `save_memory` then reports nothing writable.
//
// These tests hold the registry as the authority, and hold every refusal that
// remains to saying something true about the state it found.

let stateDir: string;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-first-primary-"));
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "FOLD_URL", "FOLD_TOKEN"]) {
    savedEnv[key] = process.env[key];
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "missing-1p.json");
  delete process.env.FOLD_URL;
  delete process.env.FOLD_TOKEN;

  const { setOrchestrationDbPathForTests } = await import("../../runtime/src/player-one-db/orchestration-store.js");
  setOrchestrationDbPathForTests(path.join(stateDir, "orchestration.db"));
});

afterAll(async () => {
  const { closeOrchestrationDb, setOrchestrationDbPathForTests } = await import(
    "../../runtime/src/player-one-db/orchestration-store.js"
  );
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function seedAgentWorkspace(db: DatabaseSync, agentId: string, localPath: string): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO workspaces
       (id, slug, name, localPath, isDefault, isManual, isPinned,
        createdAt, updatedAt, agentId, kind)
     VALUES (?, ?, ?, ?, 0, 0, 0, ?, ?, ?, 'agent')`,
  ).run(`ws-${agentId}`, agentId, agentId, localPath, now, now, agentId);
}

/** A Memory Space folder as it is left on disk, with no registry row. */
function writeUnregisteredSpace(
  systemRoot: string,
  identity: { space_kind: "agent" | "shared"; owner_agent_id: string | null } | null,
  readme = "# OLD Space\n\nWhat the previous life remembered.\n",
): void {
  fs.mkdirSync(path.join(systemRoot, "memory", "inbox"), { recursive: true });
  fs.mkdirSync(path.join(systemRoot, "memory", "library"), { recursive: true });
  fs.mkdirSync(path.join(systemRoot, "system"), { recursive: true });
  fs.writeFileSync(path.join(systemRoot, "README.md"), readme);
  fs.writeFileSync(path.join(systemRoot, "READ.md"), "stale read\n");
  fs.writeFileSync(path.join(systemRoot, "WRITE.md"), "stale write\n");
  fs.writeFileSync(
    path.join(systemRoot, "system", "access.json"),
    JSON.stringify({ audience: "internal", owners: [], agents: { "*": { r: false, w: false, s: false } } }, null, 2),
  );
  if (identity) {
    fs.writeFileSync(
      path.join(systemRoot, "system", "settings.json"),
      JSON.stringify({ sleep: { threshold_files: 15, threshold_minutes: 2880, enabled: true }, ...identity }, null, 2),
    );
  }
}

async function createPrimary(agentId: string, slug: string, extra: Record<string, unknown> = {}) {
  const { createMemorySystemCreateTool } = await import("../../runtime/src/knowledge/memory-system-create.js");
  return (await createMemorySystemCreateTool().execute("test", {
    slug,
    owner_agent: agentId,
    audience: "internal",
    title: `${agentId} memory`,
    readme: `# ${agentId} memory\n\nFresh purpose for ${agentId}.`,
    ...extra,
  })) as { status?: string; error?: string; message?: string; system_root?: string; connection?: unknown };
}

describe("an agent's first primary Memory Space", () => {
  it("lands in the agent's own workspace and is writable by its owner", async () => {
    const { getOrchestrationDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");
    const { getPrimaryAgentMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { resolveMemorySystemAccess, NO_MEMORY_SYSTEM_SCOPE } = await import(
      "../../runtime/src/knowledge/memory-system-access.js"
    );

    const workspace = path.join(stateDir, "agent-fresh");
    seedAgentWorkspace(getOrchestrationDb(), "fresh", workspace);

    const result = await createPrimary("fresh", "fresh-memory");
    expect(result.status).toBe("ok");
    expect(result.system_root).toBe(path.join(workspace, "memory"));
    expect(result.connection).toEqual({ scope: "primary", ownerAgentId: "fresh" });

    const row = getPrimaryAgentMemorySystem("fresh");
    expect(row?.slug).toBe("fresh-memory");
    // The other half of what the customer reported: with a registered primary,
    // save_memory's own resolver gives the owner a place to write.
    const access = resolveMemorySystemAccess({
      agentId: "fresh",
      spaceKind: row!.space_kind,
      ownerAgentId: row!.owner_agent_id,
      access: row!.access_json,
      policy: NO_MEMORY_SYSTEM_SCOPE,
      sandboxed: false,
    });
    expect(access.write).toBe(true);
    expect(access.scope).toBe("primary");
  });

  it("adopts an unregistered Space already sitting at the primary home (#702)", async () => {
    const { getOrchestrationDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");
    const { getPrimaryAgentMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");

    // What agent_delete leaves behind, and what a create that failed after the
    // scaffold leaves behind: the folder, with no row anywhere.
    const workspace = path.join(stateDir, "agent-ghost");
    const root = path.join(workspace, "memory");
    writeUnregisteredSpace(root, { space_kind: "agent", owner_agent_id: "ghost" });
    seedAgentWorkspace(getOrchestrationDb(), "ghost", workspace);

    const result = await createPrimary("ghost", "ghost-memory", {
      seed_files: [{ name: "fresh-seed", content: "seeded on rebuild" }],
    });

    expect(result.status).toBe("ok");
    expect(result.system_root).toBe(root);
    const row = getPrimaryAgentMemorySystem("ghost");
    expect(row?.slug).toBe("ghost-memory");
    expect(row?.system_root).toBe(root);
    // Adoption, not replacement: existing files are never overwritten, which is
    // what the refresh path has always done. New material still lands.
    expect(fs.readFileSync(path.join(root, "README.md"), "utf8")).toContain("What the previous life remembered.");
    expect(fs.readFileSync(path.join(root, "memory", "inbox", "fresh-seed.md"), "utf8")).toContain("seeded on rebuild");
  });

  it("adopts a half-written folder that never got as far as its settings file", async () => {
    const { getOrchestrationDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");
    const { getPrimaryAgentMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");

    const workspace = path.join(stateDir, "agent-halfway");
    const root = path.join(workspace, "memory");
    // ensureNewMemorySpaceDirectories ran, then the call failed before it wrote
    // anything else. Bare directories, no contracts, no row.
    fs.mkdirSync(path.join(root, "memory", "inbox"), { recursive: true });
    fs.mkdirSync(path.join(root, "memory", "library"), { recursive: true });
    fs.mkdirSync(path.join(root, "system"), { recursive: true });
    seedAgentWorkspace(getOrchestrationDb(), "halfway", workspace);

    const result = await createPrimary("halfway", "halfway-memory");
    expect(result.status).toBe("ok");
    expect(getPrimaryAgentMemorySystem("halfway")?.system_root).toBe(root);
    expect(fs.readFileSync(path.join(root, "README.md"), "utf8")).toContain("Fresh purpose for halfway.");
  });
});

describe("what a primary create still refuses, and what it says", () => {
  it("refuses a second primary and names the one that already exists", async () => {
    const { getOrchestrationDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");

    const workspace = path.join(stateDir, "agent-twice");
    seedAgentWorkspace(getOrchestrationDb(), "twice", workspace);
    expect((await createPrimary("twice", "twice-memory")).status).toBe("ok");

    const second = await createPrimary("twice", "twice-memory-again");
    expect(second.status).toBe("error");
    expect(second.error).toBe("shared_owner_not_allowed");
    expect(second.message).toContain("twice-memory");
    expect(second.message).toContain(path.join(workspace, "memory"));
  });

  it("refuses by name when the owner has no registered workspace", async () => {
    const result = await createPrimary("unregistered-worker", "unregistered-worker-memory");
    expect(result.status).toBe("error");
    expect(result.error).toBe("primary_workspace_unresolved");
    expect(result.message).toContain("unregistered-worker");
    // Never a claim about a primary nobody registered.
    expect(result.message).not.toContain("already has");
  });

  it("refuses a workspace_path that is not the owner's own workspace", async () => {
    const { getOrchestrationDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");

    const workspace = path.join(stateDir, "agent-elsewhere");
    seedAgentWorkspace(getOrchestrationDb(), "elsewhere", workspace);

    const result = await createPrimary("elsewhere", "elsewhere-memory", {
      workspace_path: path.join(stateDir, "some-other-workspace"),
    });
    expect(result.status).toBe("error");
    expect(result.error).toBe("primary_workspace_not_allowed");
    expect(result.message).toContain(workspace);
  });

  it("refuses when the primary home is already registered under another slug", async () => {
    const { getOrchestrationDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");
    const { registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");

    const workspace = path.join(stateDir, "agent-occupied");
    const root = path.join(workspace, "memory");
    writeUnregisteredSpace(root, { space_kind: "shared", owner_agent_id: null });
    seedAgentWorkspace(getOrchestrationDb(), "occupied", workspace);
    registerMemorySystem({ slug: "someone-elses-space", workspace_path: workspace, system_root: root });

    const result = await createPrimary("occupied", "occupied-memory");
    expect(result.status).toBe("error");
    expect(result.error).toBe("primary_root_registered_elsewhere");
    expect(result.message).toContain("someone-elses-space");
  });

  it("refuses to adopt an unregistered folder whose settings name another agent", async () => {
    const { getOrchestrationDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");

    const workspace = path.join(stateDir, "agent-foreign");
    const root = path.join(workspace, "memory");
    writeUnregisteredSpace(root, { space_kind: "agent", owner_agent_id: "somebody-else" });
    seedAgentWorkspace(getOrchestrationDb(), "foreign", workspace);

    const result = await createPrimary("foreign", "foreign-memory");
    expect(result.status).toBe("error");
    expect(result.error).toBe("primary_root_foreign_settings");
    expect(result.message).toContain("somebody-else");
    // The folder is left exactly as it was found.
    expect(fs.readFileSync(path.join(root, "README.md"), "utf8")).toContain("What the previous life remembered.");
  });
});
