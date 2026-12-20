import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainEvent } from "../../runtime/src/infra/domain-events/types.js";
import { closeOrchestrationDb as closeDb } from "../../runtime/src/player-one-db/orchestration-store.js";

/**
 * Fold gives a new local project no initial scan, and its watcher is off, so a
 * project made by `foldAttach` used to index nothing that was already in the
 * folder: only later changes reached Fold through the change notifier. An
 * attach that makes the project now queues ONE incremental index when its
 * caller asks for it (`initialIndex`), and never when the project was already
 * bound or the caller did not ask. Which callers ask is pinned below.
 */

let stateDir: string;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "fold-first-index-"));
  fs.mkdirSync(path.join(stateDir, "workspaces", "main"), { recursive: true });
  for (const k of [
    "PLAYER_ONE_STATE_DIR",
    "PLAYER_ONE_CONFIG_PATH",
    "FOLD_URL",
    "FOLD_TOKEN",
    "FOLD_WORKSPACE_PREFIX",
  ]) {
    savedEnv[k] = process.env[k];
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  delete process.env.PLAYER_ONE_CONFIG_PATH;
  delete process.env.FOLD_WORKSPACE_PREFIX;
  process.env.FOLD_URL = "http://fold.test.invalid:3030";
  process.env.FOLD_TOKEN = "test-token";
});

afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  closeDb();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

const foldMock = {
  getProject: vi.fn(),
  createProject: vi.fn(),
  updateProject: vi.fn(),
  reindexProject: vi.fn(),
};

vi.mock("../../runtime/src/knowledge/fold-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/knowledge/fold-client.js")>()),
  isFoldConfigured: () => true,
  getFoldClient: () => foldMock,
  getFoldBaseUrl: () => "http://fold.test.invalid:3030",
}));

function project(id: string): Record<string, unknown> {
  return { id, slug: id, name: id, provider: "local", root_path: `/data/workspaces/${id}`, include: ["**/*"] };
}

async function seedWorkspace(
  id: string,
  opts: { foldProjectId?: string | null; agentId?: string } = {},
): Promise<void> {
  const { getOrchestrationDb: getDb, sqlParams } =
    await import("../../runtime/src/player-one-db/orchestration-store.js");
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 0, ?, ?)",
  ).run(...sqlParams(id, id, id, "", path.join(stateDir, "workspaces", id), now, now));
  db.prepare("UPDATE workspaces SET foldProjectId = ? WHERE id = ?").run(...sqlParams(opts.foldProjectId ?? null, id));
  if (opts.agentId) {
    db.prepare("UPDATE workspaces SET kind = 'agent', agentId = ? WHERE id = ?").run(...sqlParams(opts.agentId, id));
  }
}

beforeEach(async () => {
  for (const fn of Object.values(foldMock)) fn.mockReset();
  const { getOrchestrationDb: getDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");
  getDb().prepare("DELETE FROM workspaces").run();
});

describe("foldAttach initialIndex", () => {
  it("queues one index of the project it has just made", async () => {
    const { foldAttach } = await import("../../runtime/src/knowledge/fold-manager.js");
    await seedWorkspace("fresh");
    foldMock.createProject.mockResolvedValue(project("fresh-proj"));
    foldMock.reindexProject.mockResolvedValue({});

    await foldAttach({ workspaceId: "fresh", subdir: "fold", initialIndex: true });

    expect(foldMock.reindexProject).toHaveBeenCalledTimes(1);
    // Incremental: no force flag, so files Fold already holds hash-skip.
    expect(foldMock.reindexProject).toHaveBeenCalledWith("fresh-proj");
  });

  it("queues nothing when the caller did not ask", async () => {
    const { foldAttach } = await import("../../runtime/src/knowledge/fold-manager.js");
    await seedWorkspace("root");
    foldMock.createProject.mockResolvedValue(project("root-proj"));

    await foldAttach({ workspaceId: "root" });

    expect(foldMock.createProject).toHaveBeenCalledTimes(1);
    expect(foldMock.reindexProject).not.toHaveBeenCalled();
  });

  it("queues nothing when the workspace's project is already bound", async () => {
    const { foldAttach } = await import("../../runtime/src/knowledge/fold-manager.js");
    await seedWorkspace("bound", { foldProjectId: "bound-proj" });
    foldMock.getProject.mockResolvedValue(project("bound-proj"));

    await foldAttach({ workspaceId: "bound", subdir: "fold", initialIndex: true });

    expect(foldMock.createProject).not.toHaveBeenCalled();
    expect(foldMock.reindexProject).not.toHaveBeenCalled();
  });

  it("keeps a live binding when Fold fails for another reason than not-found", async () => {
    const { foldAttach } = await import("../../runtime/src/knowledge/fold-manager.js");
    await seedWorkspace("blip", { foldProjectId: "blip-proj" });
    foldMock.getProject.mockRejectedValue(new Error("Fold API GET /projects/blip-proj failed (503)"));

    await expect(foldAttach({ workspaceId: "blip", initialIndex: true })).rejects.toThrow("(503)");

    expect(foldMock.createProject).not.toHaveBeenCalled();
    expect(foldMock.reindexProject).not.toHaveBeenCalled();
    const { getOrchestrationDb: getDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");
    const row = getDb().prepare("SELECT foldProjectId FROM workspaces WHERE id = ?").get("blip") as {
      foldProjectId: string;
    };
    expect(row.foldProjectId).toBe("blip-proj");
  });

  it("makes and indexes a new project when the bound one is confirmed gone", async () => {
    const { foldAttach } = await import("../../runtime/src/knowledge/fold-manager.js");
    await seedWorkspace("gone", { foldProjectId: "gone-proj" });
    foldMock.getProject.mockRejectedValue(new Error("Fold API GET /projects/gone-proj failed (404)"));
    foldMock.createProject.mockResolvedValue(project("gone-new"));
    foldMock.reindexProject.mockResolvedValue({});

    await foldAttach({ workspaceId: "gone", initialIndex: true });

    expect(foldMock.reindexProject).toHaveBeenCalledWith("gone-new");
  });

  it("caps a new project at 2 MiB per file before its first index", async () => {
    const { foldAttach } = await import("../../runtime/src/knowledge/fold-manager.js");
    await seedWorkspace("capped");
    foldMock.createProject.mockResolvedValue(project("capped-proj"));
    foldMock.updateProject.mockResolvedValue(project("capped-proj"));
    foldMock.reindexProject.mockResolvedValue({});

    await foldAttach({ workspaceId: "capped", subdir: "fold", initialIndex: true });

    expect(foldMock.updateProject).toHaveBeenCalledWith("capped-proj", { max_file_bytes: 2_097_152 });
    // Create, then cap, then the first index: an index queued before the cap
    // would run at the server's larger default.
    const createdAt = foldMock.createProject.mock.invocationCallOrder[0];
    const cappedAt = foldMock.updateProject.mock.invocationCallOrder[0];
    const indexedAt = foldMock.reindexProject.mock.invocationCallOrder[0];
    expect(createdAt).toBeLessThan(cappedAt);
    expect(cappedAt).toBeLessThan(indexedAt);
  });

  it("never caps a project that was already bound", async () => {
    const { foldAttach } = await import("../../runtime/src/knowledge/fold-manager.js");
    await seedWorkspace("old", { foldProjectId: "old-proj" });
    foldMock.getProject.mockResolvedValue(project("old-proj"));

    await foldAttach({ workspaceId: "old", initialIndex: true });

    expect(foldMock.updateProject).not.toHaveBeenCalled();
  });

  it("keeps the attach but skips the first index when the cap cannot be set", async () => {
    const { foldAttach } = await import("../../runtime/src/knowledge/fold-manager.js");
    await seedWorkspace("uncapped");
    foldMock.createProject.mockResolvedValue(project("uncapped-proj"));
    foldMock.updateProject.mockRejectedValue(new Error("Fold API PUT /projects/uncapped-proj failed (500)"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const got = await foldAttach({ workspaceId: "uncapped", subdir: "fold", initialIndex: true });

    expect(got).toMatchObject({ id: "uncapped-proj" });
    expect(foldMock.reindexProject).not.toHaveBeenCalled();
    const { getOrchestrationDb: getDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");
    const row = getDb().prepare("SELECT foldProjectId FROM workspaces WHERE id = ?").get("uncapped") as {
      foldProjectId: string;
    };
    expect(row.foldProjectId).toBe("uncapped-proj");
    expect(warn.mock.calls.flat().join(" ")).toContain("could not cap its file size");
    warn.mockRestore();
  });

  it("keeps the attach when queueing the index fails", async () => {
    const { foldAttach } = await import("../../runtime/src/knowledge/fold-manager.js");
    await seedWorkspace("flaky");
    foldMock.createProject.mockResolvedValue(project("flaky-proj"));
    foldMock.reindexProject.mockRejectedValue(new Error("fold busy"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const got = await foldAttach({ workspaceId: "flaky", subdir: "fold", initialIndex: true });

    expect(got).toMatchObject({ id: "flaky-proj" });
    const { getOrchestrationDb: getDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");
    const row = getDb().prepare("SELECT foldProjectId FROM workspaces WHERE id = ?").get("flaky") as {
      foldProjectId: string;
    };
    expect(row.foldProjectId).toBe("flaky-proj");
    expect(warn.mock.calls.flat().join(" ")).toContain("could not queue its first index");
    warn.mockRestore();
  });
});

describe("which attach paths ask for the first index", () => {
  it("the boot auto-attach of an agent's fold/ corpus does", async () => {
    const { ensureFoldAttachedForAgentWorkspaces } = await import("../../runtime/src/knowledge/fold-manager.js");
    await seedWorkspace("agent-ws", { agentId: "eira" });
    foldMock.createProject.mockResolvedValue(project("agent-proj"));
    foldMock.reindexProject.mockResolvedValue({});

    const result = await ensureFoldAttachedForAgentWorkspaces();

    expect(result.attached).toBe(1);
    expect(foldMock.reindexProject).toHaveBeenCalledWith("agent-proj");
  });

  it("agent create, restore and the Knowledge tab pass it; nothing else does", () => {
    // Source pins for the callers whose full paths need a whole agent or a
    // restore to drive: each attach call names initialIndex exactly where the
    // cost is small or agreed, and nowhere else.
    const repo = path.resolve(__dirname, "../..");
    const read = (rel: string) => fs.readFileSync(path.join(repo, rel), "utf8");
    expect(read("runtime/src/agents/registry/create.ts")).toMatch(/subdir: "fold",\s*initialIndex: true,/);
    expect(read("runtime/src/backup/restore-reconcile.ts")).toContain("initialIndex: true });");
    expect(read("ui/src/components/workspace/FoldIndexPrompt.tsx")).toContain(
      "api.attachWorkspace({ workspaceId, initialIndex: true })",
    );
  });
});

describe("the workspace watcher hears about a binding change", () => {
  // The watcher keeps each workspace's Fold binding in memory and re-reads it
  // on `workspace.updated`. Without the event an attach on a running gateway
  // left the watcher treating the workspace as unbound until a restart, so a
  // file written after "Index this workspace" never reached Fold.
  async function collectUpdates(): Promise<{ events: DomainEvent[]; stop: () => void }> {
    const { subscribeDomainEvents } = await import("../../runtime/src/infra/domain-events/bus.js");
    const events: DomainEvent[] = [];
    const stop = subscribeDomainEvents((event) => {
      if (event.type === "workspace.updated") events.push(event);
    });
    return { events, stop };
  }

  it("an attach that makes the project announces it", async () => {
    const { foldAttach, FOLD_BINDING_ACTION } = await import("../../runtime/src/knowledge/fold-manager.js");
    await seedWorkspace("announce");
    foldMock.createProject.mockResolvedValue(project("announce-proj"));
    const { events, stop } = await collectUpdates();

    await foldAttach({ workspaceId: "announce" });
    await new Promise((resolve) => setImmediate(resolve));
    stop();

    expect(events.map((e) => [e.workspaceId, e.payload?.action])).toEqual([["announce", FOLD_BINDING_ACTION]]);
  });

  it("an attach that finds its project bound announces nothing", async () => {
    const { foldAttach } = await import("../../runtime/src/knowledge/fold-manager.js");
    await seedWorkspace("quiet", { foldProjectId: "quiet-proj" });
    foldMock.getProject.mockResolvedValue(project("quiet-proj"));
    const { events, stop } = await collectUpdates();

    await foldAttach({ workspaceId: "quiet", initialIndex: true });
    await new Promise((resolve) => setImmediate(resolve));
    stop();

    expect(events).toEqual([]);
  });

  it("the search indexer skips that action, by the same name", async () => {
    // A binding change touches no file, so the keyword index must not re-crawl
    // the workspace for it. The indexer names the action as a literal rather
    // than import the Fold layer; this keeps the two spellings together.
    const { FOLD_BINDING_ACTION } = await import("../../runtime/src/knowledge/fold-manager.js");
    const repo = path.resolve(__dirname, "../..");
    const indexer = fs.readFileSync(path.join(repo, "runtime/src/search/search-indexer.ts"), "utf8");
    expect(indexer).toContain(`if (event.payload?.action === "${FOLD_BINDING_ACTION}") {`);
  });
});
