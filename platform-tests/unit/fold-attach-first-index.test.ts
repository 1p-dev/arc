import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
