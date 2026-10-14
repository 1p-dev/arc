import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// #704 -- an agent's primary Memory Space was invisible to the rescan.
//
// `scanForMemorySystems` walked exactly two shapes per workspace: a legacy
// engram root, and `<ws>/memories/<slug>`. Every agent primary lives at
// `<agent-ws>/memory`, so a primary that lost its registry row -- a create that
// died after writing the scaffold, or the folder `agent_delete` leaves behind --
// was never discovered. `memory_system_rescan` answered `discovered: []` with
// the Space sitting on disk, which is what the customer in #702 saw when they
// tried to repair it themselves.
//
// The sweep is a WRITE path (it registers what it finds), so these tests pin
// what it adopts and, just as hard, the four states it refuses to adopt:
// registering a folder whose own settings say something else would put a lie in
// the registry, which is worse than the gap being fixed.

let stateDir: string;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-rescan-primary-"));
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

function seedPlainWorkspace(db: DatabaseSync, slug: string, localPath: string): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO workspaces
       (id, slug, name, localPath, isDefault, isManual, isPinned,
        createdAt, updatedAt, agentId, kind)
     VALUES (?, ?, ?, ?, 0, 1, 0, ?, ?, NULL, 'local')`,
  ).run(`ws-${slug}`, slug, slug, localPath, now, now);
}

/** A Memory Space folder as it is left on disk, with no registry row. */
function writeUnregisteredSpace(
  systemRoot: string,
  identity: { space_kind: "agent" | "shared"; owner_agent_id: string | null } | null,
  readme = "# Left behind\n\nWhat the previous life remembered.\n",
): void {
  fs.mkdirSync(path.join(systemRoot, "memory", "inbox"), { recursive: true });
  fs.mkdirSync(path.join(systemRoot, "system"), { recursive: true });
  fs.writeFileSync(path.join(systemRoot, "README.md"), readme);
  fs.writeFileSync(path.join(systemRoot, "READ.md"), "read\n");
  fs.writeFileSync(path.join(systemRoot, "WRITE.md"), "write\n");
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

async function store() {
  return await import("../../runtime/src/knowledge/memory-systems.js");
}

async function db(): Promise<DatabaseSync> {
  const { getOrchestrationDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");
  return getOrchestrationDb();
}

describe("the rescan sweep finds an agent's primary Memory Space", () => {
  it("registers an unregistered primary and names its owner", async () => {
    const { scanForMemorySystems, getMemorySystem, getPrimaryAgentMemorySystem } = await store();
    const workspace = path.join(stateDir, "ws-lost");
    seedAgentWorkspace(await db(), "lost", workspace);
    const systemRoot = path.join(workspace, "memory");
    writeUnregisteredSpace(systemRoot, { space_kind: "agent", owner_agent_id: "lost" });

    const report = scanForMemorySystems([workspace]);

    expect(report.registered_primaries).toEqual([
      { slug: "lost-mem", owner_agent_id: "lost", path: systemRoot },
    ]);
    // The slug rides `registered` too, so the rescan tool reports it as
    // discovered exactly the way it reports a discovered shared Space -- and
    // `discovered`, the sweep's own word for "had no row before this pass".
    expect(report.registered).toContain("lost-mem");
    expect(report.discovered).toContain("lost-mem");
    expect(report.skipped_primaries).toEqual([]);
    expect(getMemorySystem("lost-mem")).toMatchObject({
      system_root: systemRoot,
      workspace_path: workspace,
      space_kind: "agent",
      owner_agent_id: "lost",
    });
    expect(getPrimaryAgentMemorySystem("lost")?.slug).toBe("lost-mem");
  });

  it("does not report the same primary twice", async () => {
    const { scanForMemorySystems } = await store();
    const workspace = path.join(stateDir, "ws-lost");

    const second = scanForMemorySystems([workspace]);

    expect(second.registered_primaries).toEqual([]);
    expect(second.registered).not.toContain("lost-mem");
    expect(second.discovered).toEqual([]);
    expect(second.skipped_primaries).toEqual([]);
  });

  it("is invisible while the agent is gone and found again once the id is forged back (#702)", async () => {
    const { scanForMemorySystems, getMemorySystem } = await store();
    const workspace = path.join(stateDir, "ws-rebuilt");
    const systemRoot = path.join(workspace, "memory");
    writeUnregisteredSpace(systemRoot, { space_kind: "agent", owner_agent_id: "rebuilt" });

    // `agent_delete` drops the workspaces row and leaves the folder on disk.
    // With no agent owning that path the sweep must not adopt it: nothing on
    // the instance claims it yet.
    const gone = scanForMemorySystems([workspace]);
    expect(gone.registered_primaries).toEqual([]);
    expect(gone.skipped_primaries).toEqual([]);
    expect(getMemorySystem("rebuilt-mem")).toBeNull();

    // Forging the id again re-registers the workspace at the same path.
    seedAgentWorkspace(await db(), "rebuilt", workspace);
    const back = scanForMemorySystems([workspace]);
    expect(back.registered_primaries).toEqual([
      { slug: "rebuilt-mem", owner_agent_id: "rebuilt", path: systemRoot },
    ]);
    expect(getMemorySystem("rebuilt-mem")?.system_root).toBe(systemRoot);
  });

  it("takes the next free slug when the canonical one is live elsewhere", async () => {
    const { scanForMemorySystems, registerMemorySystem, getMemorySystem } = await store();
    const squatter = path.join(stateDir, "ws-squatter", "memories", "taken-mem");
    writeUnregisteredSpace(squatter, null);
    registerMemorySystem({
      slug: "taken-mem",
      workspace_path: path.join(stateDir, "ws-squatter"),
      system_root: squatter,
    });

    const workspace = path.join(stateDir, "ws-taken");
    seedAgentWorkspace(await db(), "taken", workspace);
    const systemRoot = path.join(workspace, "memory");
    writeUnregisteredSpace(systemRoot, { space_kind: "agent", owner_agent_id: "taken" });

    const report = scanForMemorySystems([workspace]);

    expect(report.registered_primaries).toEqual([
      { slug: "taken-mem-2", owner_agent_id: "taken", path: systemRoot },
    ]);
    // The live Space keeps its slug and its root.
    expect(getMemorySystem("taken-mem")?.system_root).toBe(squatter);
  });
});

describe("what the sweep refuses to adopt, and what it says", () => {
  it("will not adopt a folder whose own settings name another agent", async () => {
    const { scanForMemorySystems, getMemorySystem } = await store();
    const workspace = path.join(stateDir, "ws-foreign");
    seedAgentWorkspace(await db(), "foreign", workspace);
    const systemRoot = path.join(workspace, "memory");
    writeUnregisteredSpace(systemRoot, { space_kind: "agent", owner_agent_id: "somebody-else" });

    const report = scanForMemorySystems([workspace]);

    expect(report.registered_primaries).toEqual([]);
    expect(report.skipped_primaries).toHaveLength(1);
    expect(report.skipped_primaries[0]).toMatchObject({ path: systemRoot, owner_agent_id: "foreign" });
    expect(report.skipped_primaries[0].reason).toContain("somebody-else");
    expect(getMemorySystem("foreign-mem")).toBeNull();
  });

  it("will not adopt a folder whose own settings say it is shared", async () => {
    const { scanForMemorySystems, getMemorySystem } = await store();
    const workspace = path.join(stateDir, "ws-shared-settings");
    seedAgentWorkspace(await db(), "sharedsettings", workspace);
    const systemRoot = path.join(workspace, "memory");
    writeUnregisteredSpace(systemRoot, { space_kind: "shared", owner_agent_id: null });

    const report = scanForMemorySystems([workspace]);

    // registerMemorySystem takes space_kind and owner_agent_id from that file,
    // so adopting this folder would file a SHARED row at the primary home while
    // the report claimed a primary, and the owner would still have nothing
    // writable -- the #702 outcome with a different cause.
    expect(report.registered_primaries).toEqual([]);
    expect(report.skipped_primaries[0]?.reason).toContain("shared");
    expect(getMemorySystem("sharedsettings-mem")).toBeNull();
  });

  it("reports a half-written folder that never got as far as its settings file", async () => {
    const { scanForMemorySystems, getMemorySystem } = await store();
    const workspace = path.join(stateDir, "ws-halfwritten");
    seedAgentWorkspace(await db(), "halfwritten", workspace);
    const systemRoot = path.join(workspace, "memory");
    writeUnregisteredSpace(systemRoot, null);

    const report = scanForMemorySystems([workspace]);

    // Nothing on disk says whose Space this is, and the sweep writes no files,
    // so it is named for memory_system_create to adopt (which it does, #702).
    expect(report.registered_primaries).toEqual([]);
    expect(report.skipped_primaries).toHaveLength(1);
    expect(report.skipped_primaries[0]).toMatchObject({ path: systemRoot, owner_agent_id: "halfwritten" });
    expect(report.skipped_primaries[0].reason).toContain("memory_system_create");
    expect(getMemorySystem("halfwritten-mem")).toBeNull();
  });

  it("will not give an owner a second primary, and names the one it already has", async () => {
    const { scanForMemorySystems, registerMemorySystem, getPrimaryAgentMemorySystem } = await store();
    const workspace = path.join(stateDir, "ws-twice");
    seedAgentWorkspace(await db(), "twice", workspace);

    // The owner's registered primary lives somewhere else entirely.
    const elsewhere = path.join(stateDir, "ws-twice-old", "memories", "twice-old-mem");
    writeUnregisteredSpace(elsewhere, { space_kind: "agent", owner_agent_id: "twice" });
    registerMemorySystem({
      slug: "twice-old-mem",
      workspace_path: path.join(stateDir, "ws-twice-old"),
      system_root: elsewhere,
    });
    expect(getPrimaryAgentMemorySystem("twice")?.slug).toBe("twice-old-mem");

    const systemRoot = path.join(workspace, "memory");
    writeUnregisteredSpace(systemRoot, { space_kind: "agent", owner_agent_id: "twice" });
    const report = scanForMemorySystems([workspace]);

    // A second agent row for one owner is refused by the partial unique index,
    // so this has to be caught here or the sweep reports an opaque SQL error.
    expect(report.registered_primaries).toEqual([]);
    expect(report.errors).toEqual([]);
    expect(report.skipped_primaries[0]?.reason).toContain("twice-old-mem");
    expect(report.skipped_primaries[0]?.reason).toContain(elsewhere);
    expect(getPrimaryAgentMemorySystem("twice")?.system_root).toBe(elsewhere);
  });
});

describe("the walks that were already there are unchanged", () => {
  it("still registers <ws>/memories/<slug>, in an agent workspace and outside one", async () => {
    const { scanForMemorySystems, getMemorySystem } = await store();

    const agentWs = path.join(stateDir, "ws-both");
    seedAgentWorkspace(await db(), "both", agentWs);
    const primaryRoot = path.join(agentWs, "memory");
    const sharedInAgentWs = path.join(agentWs, "memories", "both-notes");
    writeUnregisteredSpace(primaryRoot, { space_kind: "agent", owner_agent_id: "both" });
    writeUnregisteredSpace(sharedInAgentWs, null);

    const report = scanForMemorySystems([agentWs]);

    expect(report.registered).toContain("both-notes");
    expect(report.registered).toContain("both-mem");
    expect(getMemorySystem("both-notes")).toMatchObject({
      system_root: sharedInAgentWs,
      space_kind: "shared",
    });
    expect(getMemorySystem("both-mem")?.space_kind).toBe("agent");

    // Both were discoveries. A second sweep refreshes them -- they ride
    // `registered` again -- but discovers nothing, which is what the callers
    // key their Fold attach on.
    expect(report.discovered).toEqual(expect.arrayContaining(["both-notes", "both-mem"]));
    const again = scanForMemorySystems([agentWs]);
    expect(again.registered).toContain("both-notes");
    expect(again.discovered).toEqual([]);
  });

  it("refreshes a Space registered under another spelling of the same directory instead of calling it a copy", async () => {
    const { scanForMemorySystems, registerMemorySystem, getMemorySystem } = await store();
    // One directory, two spellings: the registered row names it through a
    // symlink (mai's `~/.openclaw` -> `~/.easy`), the sweep walks the real path.
    const realWs = path.join(stateDir, "ws-spelled-real");
    const linkWs = path.join(stateDir, "ws-spelled-link");
    const realRoot = path.join(realWs, "memories", "spelled");
    writeUnregisteredSpace(realRoot, null, "# Spelled once\n\nRegistered through the link.\n");
    fs.symlinkSync(realWs, linkWs, "dir");
    const linkRoot = path.join(linkWs, "memories", "spelled");
    registerMemorySystem({ slug: "spelled", workspace_path: linkWs, system_root: linkRoot });
    const before = getMemorySystem("spelled")!;

    // The README changes on disk; the sweep is what carries that into the row.
    fs.writeFileSync(path.join(realRoot, "README.md"), "# Spelled twice\n\nRefreshed by the sweep.\n");
    const report = scanForMemorySystems([realWs]);

    // Not a duplicate copy: the same Space, refreshed under the row's own
    // spelling, so its root and binding version stay put.
    expect(report.skipped_duplicates).toEqual([]);
    expect(report.registered).toContain("spelled");
    expect(report.discovered).not.toContain("spelled");
    const after = getMemorySystem("spelled")!;
    expect(after.system_root).toBe(linkRoot);
    expect(after.workspace_path).toBe(linkWs);
    expect(after.binding_version).toBe(before.binding_version);
    expect(after.title).toBe("Spelled twice");

    // The control: a genuinely different directory holding the same slug is
    // still a copy, still skipped, and the live row is untouched.
    const copyWs = path.join(stateDir, "ws-spelled-copy");
    writeUnregisteredSpace(path.join(copyWs, "memories", "spelled"), null);
    const copy = scanForMemorySystems([copyWs]);
    expect(copy.skipped_duplicates).toEqual([
      { slug: "spelled", path: path.join(copyWs, "memories", "spelled"), registered_root: linkRoot },
    ]);
    expect(getMemorySystem("spelled")?.system_root).toBe(linkRoot);
  });

  it("does not visit the primary home of a workspace no agent owns", async () => {
    const { scanForMemorySystems, getMemorySystem } = await store();
    const workspace = path.join(stateDir, "ws-plain");
    seedPlainWorkspace(await db(), "plain", workspace);
    // A folder in the primary shape, in a workspace that belongs to nobody.
    writeUnregisteredSpace(path.join(workspace, "memory"), { space_kind: "agent", owner_agent_id: "plain" });
    const shared = path.join(workspace, "memories", "plain-notes");
    writeUnregisteredSpace(shared, null);

    const report = scanForMemorySystems([workspace]);

    expect(report.registered).toEqual(["plain-notes"]);
    expect(report.registered_primaries).toEqual([]);
    expect(report.skipped_primaries).toEqual([]);
    expect(getMemorySystem("plain-mem")).toBeNull();
    expect(getMemorySystem("plain-notes")?.system_root).toBe(shared);
  });
});

describe("memory_system_rescan carries the discovery to the agent", () => {
  it("announces a recovered primary with its owner, and only the first time", async () => {
    const { createMemorySystemRescanTool } = await import("../../runtime/src/knowledge/memory-system-manage.js");
    const workspace = path.join(stateDir, "ws-tool");
    seedAgentWorkspace(await db(), "tool", workspace);
    const systemRoot = path.join(workspace, "memory");
    writeUnregisteredSpace(systemRoot, { space_kind: "agent", owner_agent_id: "tool" });

    const first = (await createMemorySystemRescanTool().execute("t", {})) as Record<string, any>;

    expect(first.status).toBe("ok");
    expect(first.discovered).toContain("tool-mem");
    expect(first.discovered_primaries).toEqual([
      { slug: "tool-mem", owner_agent_id: "tool", path: systemRoot },
    ]);
    expect(String(first.message)).toContain("tool-mem is tool's primary");
    // The folders this file left in states the sweep refuses are reported, not
    // adopted, and the tool says where to look.
    expect(String(first.message)).toContain("skipped_primaries[]");

    const second = (await createMemorySystemRescanTool().execute("t", {})) as Record<string, any>;

    expect(second.discovered).toEqual([]);
    expect(second.discovered_primaries).toBeUndefined();
  });
});
