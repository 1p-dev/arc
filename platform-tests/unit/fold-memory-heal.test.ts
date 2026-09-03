import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closeOrchestrationDb as closeDb } from "../../runtime/src/easy-db/orchestration-store.js";

// The RC-D indexing gap (2026-07-03): fold-backed memory systems never index
// on k8s tenants — local fold projects get no initial scan, the tenant fold
// watcher is off, and nothing verified anything. Covered here:
//   - ensureMemorySystemIndexed: stats probe → incremental reindex → bounded
//     poll, honest verdicts (indexed / reindex_queued / verified /
//     verify_failed / empty_source).
//   - attachFoldToMemorySystem migration guards: never relocate a project
//     claimed by a workspaces row or another system (the 0.2.2 LLM migration
//     bound legacy engrams to the agent's own corpus project); adopt an
//     existing workspace project over the same root instead of duplicating;
//     refuse to heal across fold endpoints.
//   - getMemorySystemFoldStatus health classification (RC-E UI surface).
//   - runFoldBindingHealSweep: once-per-instance marker + the provably-safe
//     orphan duplicate delete (the live 2ccc57dc case) + report-only default.
//   - runFoldEmptyIndexProbe: empty/behind indexes get ONE incremental
//     reindex, for memory systems AND workspace corpora (Linode scout/social).

let stateDir: string;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "fold-heal-"));
  for (const k of ["EASY_STATE_DIR", "EASY_CONFIG_PATH", "FOLD_URL", "FOLD_TOKEN", "FOLD_WORKSPACE_PREFIX"]) {
    savedEnv[k] = process.env[k];
  }
  process.env.EASY_STATE_DIR = stateDir;
  delete process.env.EASY_CONFIG_PATH;
  delete process.env.FOLD_WORKSPACE_PREFIX;
  process.env.FOLD_URL = "http://fold.test.invalid:3030";
  process.env.FOLD_TOKEN = "test-token";
});

afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  // Windows: release the SQLite handle before unlinking the temp state dir.
  closeDb();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Fold client mock (shared mutable object — added fns are visible everywhere)
// ---------------------------------------------------------------------------

const foldMock = {
  getProject: vi.fn(),
  relocateProject: vi.fn(),
  createProject: vi.fn(),
  getProjectStats: vi.fn(),
  reindexProject: vi.fn(),
  listProjects: vi.fn(),
  deleteProject: vi.fn(),
  listMemories: vi.fn(),
  deleteMemory: vi.fn(),
  health: vi.fn(),
};

vi.mock("../../runtime/src/knowledge/fold-client.js", async (importOriginal) => ({
  // Real module first: FoldApiError must be the REAL class, because the
  // workspace dead-binding heal decides destructive clears via instanceof.
  ...(await importOriginal<typeof import("../../runtime/src/knowledge/fold-client.js")>()),
  isFoldConfigured: () => true,
  getFoldClient: () => foldMock,
  getFoldBaseUrl: () => "http://fold.test.invalid:3030",
}));

beforeEach(() => {
  for (const fn of Object.values(foldMock)) fn.mockReset();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Modern-shape system: contract files + memory/inbox (indexed root = <root>/memory). */
function seedContractFiles(systemRoot: string): void {
  fs.mkdirSync(path.join(systemRoot, "system"), { recursive: true });
  fs.mkdirSync(path.join(systemRoot, "memory", "inbox"), { recursive: true });
  writeContracts(systemRoot);
}

/** Legacy engram shapes: contract files WITHOUT memory/ so inboxPath falls
 *  back to the given inbox location. */
function seedLegacyContractFiles(systemRoot: string, inboxRel: string): void {
  fs.mkdirSync(path.join(systemRoot, "system"), { recursive: true });
  fs.mkdirSync(path.join(systemRoot, ...inboxRel.split("/")), { recursive: true });
  writeContracts(systemRoot);
}

function writeContracts(systemRoot: string): void {
  fs.writeFileSync(path.join(systemRoot, "README.md"), "# Test system\n\nPurpose line.\n");
  fs.writeFileSync(path.join(systemRoot, "READ.md"), "read\n");
  fs.writeFileSync(path.join(systemRoot, "WRITE.md"), "write\n");
  fs.writeFileSync(
    path.join(systemRoot, "system", "access.json"),
    JSON.stringify({
      audience: "internal",
      owners: ["main"],
      agents: { "*": { r: true, w: true, s: true } },
    }, null, 2),
  );
}

async function seedWorkspace(id: string, localPath: string, foldProjectId: string | null, foldSubdir?: string): Promise<void> {
  const { getOrchestrationDb: getDb, sqlParams } = await import("../../runtime/src/easy-db/orchestration-store.js");
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 0, ?, ?)",
  ).run(...sqlParams(id, id, id, "", localPath, now, now));
  db.prepare("UPDATE workspaces SET foldProjectId = ?, foldSubdir = ? WHERE id = ?")
    .run(...sqlParams(foldProjectId, foldSubdir ?? null, id));
}

/** Clean slate for tests that enumerate the whole registry. */
async function wipeRegistry(): Promise<void> {
  const { getOrchestrationDb: getDb } = await import("../../runtime/src/easy-db/orchestration-store.js");
  const db = getDb();
  db.prepare("DELETE FROM memory_systems").run();
  db.prepare("DELETE FROM workspaces").run();
}

// ---------------------------------------------------------------------------
// ensureMemorySystemIndexed
// ---------------------------------------------------------------------------

describe("ensureMemorySystemIndexed", () => {
  it("queues an incremental reindex when the index is empty and files exist", async () => {
    const { registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { ensureMemorySystemIndexed } = await import("../../runtime/src/knowledge/fold-manager.js");

    const root = path.join(stateDir, "ws-idx", "memories", "kb-idx");
    seedContractFiles(root);
    fs.writeFileSync(path.join(root, "memory", "inbox", "note.md"), "hello\n");
    registerMemorySystem({
      slug: "kb-idx", workspace_path: path.join(stateDir, "ws-idx"), system_root: root,
      fold_project: "kb-idx", fold_project_id: "idx-1",
    });

    foldMock.getProjectStats.mockResolvedValue({ total_memories: 0 });
    foldMock.reindexProject.mockResolvedValue({ job_id: "j1", status: "queued", message: "" });

    const out = await ensureMemorySystemIndexed("kb-idx");
    expect(out.status).toBe("reindex_queued");
    expect(out.job_id).toBe("j1");
    expect(out.source_files).toBe(1);
    expect(foldMock.reindexProject).toHaveBeenCalledWith("idx-1");
  });

  it("reports verified once the count moves during the poll", async () => {
    const { ensureMemorySystemIndexed } = await import("../../runtime/src/knowledge/fold-manager.js");
    foldMock.getProjectStats
      .mockResolvedValueOnce({ total_memories: 0 })
      .mockResolvedValue({ total_memories: 3 });
    foldMock.reindexProject.mockResolvedValue({ job_id: "j2", status: "queued", message: "" });

    const out = await ensureMemorySystemIndexed("kb-idx", { poll: true, timeoutMs: 500, pollIntervalMs: 10 });
    expect(out.status).toBe("verified");
    expect(out.memory_count).toBe(3);
  });

  it("reports verify_failed when the count never moves", async () => {
    const { ensureMemorySystemIndexed } = await import("../../runtime/src/knowledge/fold-manager.js");
    foldMock.getProjectStats.mockResolvedValue({ total_memories: 0 });
    foldMock.reindexProject.mockResolvedValue({ job_id: "j3", status: "queued", message: "" });

    const out = await ensureMemorySystemIndexed("kb-idx", { poll: true, timeoutMs: 60, pollIntervalMs: 10 });
    expect(out.status).toBe("verify_failed");
    expect(out.error).toMatch(/still reports 0/);
  });

  it("is a no-op when the index already covers the files", async () => {
    const { ensureMemorySystemIndexed } = await import("../../runtime/src/knowledge/fold-manager.js");
    foldMock.getProjectStats.mockResolvedValue({ total_memories: 5 });
    const out = await ensureMemorySystemIndexed("kb-idx");
    expect(out.status).toBe("indexed");
    expect(foldMock.reindexProject).not.toHaveBeenCalled();
  });

  // #676: the health test used to be "memories >= source files", which cannot
  // be right. Chunking makes one file yield any number of memories, and Fold
  // deliberately skips some files entirely, so a healthy index sat one memory
  // short of its file count and the attach reported
  // "index verification FAILED ... Search will find nothing until this is
  // resolved" against an index that was answering searches at that moment.
  it("treats a healthy index with fewer memories than files as indexed", async () => {
    const { registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { ensureMemorySystemIndexed } = await import("../../runtime/src/knowledge/fold-manager.js");

    const root = path.join(stateDir, "ws-chunked", "memories", "kb-chunked");
    seedContractFiles(root);
    for (let i = 0; i < 3; i++) {
      fs.writeFileSync(path.join(root, "memory", "inbox", `note-${i}.md`), "hello\n");
    }
    registerMemorySystem({
      slug: "kb-chunked", workspace_path: path.join(stateDir, "ws-chunked"), system_root: root,
      fold_project: "kb-chunked", fold_project_id: "chunked-1",
    });

    // Two memories for three files: one file was skipped (tiny_file), which is
    // Fold working as designed. Both routes agree here, so the only thing
    // under test is the comparison, not where the number came from.
    foldMock.getProject.mockResolvedValue({ id: "chunked-1", slug: "kb-chunked", memory_count: 2 });
    foldMock.getProjectStats.mockResolvedValue({ total_memories: 2 });
    foldMock.reindexProject.mockResolvedValue({ job_id: "never", status: "queued", message: "" });

    const out = await ensureMemorySystemIndexed("kb-chunked", { poll: true, timeoutMs: 200, pollIntervalMs: 10 });
    expect(out.status).toBe("indexed");
    expect(out.memory_count).toBe(2);
    expect(out.source_files).toBe(3);
    expect(foldMock.reindexProject).not.toHaveBeenCalled();
  });

  it("reads the count from Fold's project record, not from the stats route", async () => {
    const { ensureMemorySystemIndexed } = await import("../../runtime/src/knowledge/fold-manager.js");
    // The live divergence from #676: GET /projects/<id> says 155, /stats says
    // 130. One index must not produce two verdicts -- the project record is
    // the number Fold reports and the number the UI already shows.
    foldMock.getProject.mockResolvedValue({ id: "chunked-1", slug: "kb-chunked", memory_count: 155 });
    foldMock.getProjectStats.mockResolvedValue({ total_memories: 130 });

    const out = await ensureMemorySystemIndexed("kb-chunked");
    expect(out.memory_count).toBe(155);
    expect(out.status).toBe("indexed");
    expect(foldMock.getProjectStats).not.toHaveBeenCalled();
  });

  it("falls back to the stats route when the project record carries no count", async () => {
    const { ensureMemorySystemIndexed } = await import("../../runtime/src/knowledge/fold-manager.js");
    // Older Fold servers, and the control that the reader above is doing the
    // choosing rather than the project record simply always being present.
    foldMock.getProject.mockResolvedValue({ id: "chunked-1", slug: "kb-chunked" });
    foldMock.getProjectStats.mockResolvedValue({ total_memories: 7 });

    const out = await ensureMemorySystemIndexed("kb-chunked");
    expect(out.memory_count).toBe(7);
    expect(out.status).toBe("indexed");
  });

  it("says what it checked when verification really fails", async () => {
    const { ensureMemorySystemIndexed } = await import("../../runtime/src/knowledge/fold-manager.js");
    foldMock.getProject.mockResolvedValue({ id: "chunked-1", slug: "kb-chunked", memory_count: 0 });
    foldMock.getProjectStats.mockResolvedValue({ total_memories: 0 });
    foldMock.reindexProject.mockResolvedValue({ job_id: "j4", status: "queued", message: "" });

    const out = await ensureMemorySystemIndexed("kb-chunked", { poll: true, timeoutMs: 60, pollIntervalMs: 10 });
    expect(out.status).toBe("verify_failed");
    // The verdict is now "nothing indexed at all", which is the only state in
    // which the caller's "search will find nothing" warning is true...
    expect(out.error).toMatch(/still reports 0 memories/);
    // ...and the message names the check rather than implying a relation
    // between memory count and file count that chunking makes meaningless.
    expect(out.error).toMatch(/checked/i);
    expect(out.error).not.toMatch(/for 3 source file\(s\)/);
  });

  it("does not reindex an empty source dir", async () => {
    const { registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { ensureMemorySystemIndexed } = await import("../../runtime/src/knowledge/fold-manager.js");
    const root = path.join(stateDir, "ws-empty", "memories", "kb-empty");
    seedContractFiles(root);
    registerMemorySystem({
      slug: "kb-empty", workspace_path: path.join(stateDir, "ws-empty"), system_root: root,
      fold_project: "kb-empty", fold_project_id: "empty-1",
    });
    foldMock.getProjectStats.mockResolvedValue({ total_memories: 0 });
    const out = await ensureMemorySystemIndexed("kb-empty");
    expect(out.status).toBe("empty_source");
    expect(foldMock.reindexProject).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// attachFoldToMemorySystem migration guards
// ---------------------------------------------------------------------------

describe("attachFoldToMemorySystem migration guards", () => {
  it("never relocates a project claimed by a workspace — clears the bad binding and attaches fresh", async () => {
    const { registerMemorySystem, getMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { attachFoldToMemorySystem } = await import("../../runtime/src/knowledge/fold-manager.js");

    const ws = path.join(stateDir, "ws-claim");
    const root = path.join(ws, "memories", "kb-claim");
    seedContractFiles(root);
    // Bad LLM-migration binding: names the agent's corpus project.
    registerMemorySystem({
      slug: "kb-claim", workspace_path: ws, system_root: root,
      fold_project: "main", fold_project_id: "corpus-1",
    });
    await seedWorkspace("ws-claim-row", path.join(stateDir, "agent-main"), "corpus-1", "fold");

    foldMock.getProject.mockResolvedValue({ id: "corpus-1", slug: "main", root_path: path.join(stateDir, "agent-main", "fold") });
    foldMock.createProject.mockImplementation(async (p: { slug: string; root_path: string }) => ({
      id: "fresh-1", slug: p.slug, root_path: p.root_path,
    }));

    const project = await attachFoldToMemorySystem("kb-claim");
    expect(foldMock.relocateProject).not.toHaveBeenCalled();
    expect(foldMock.createProject).toHaveBeenCalled();
    expect(project?.id).toBe("fresh-1");
    expect(getMemorySystem("kb-claim")?.fold_project_id).toBe("fresh-1");
  });

  it("keeps a shared legacy binding (content inside a claimed corpus project) and repairs the row halves", async () => {
    const { registerMemorySystem, getMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { attachFoldToMemorySystem } = await import("../../runtime/src/knowledge/fold-manager.js");

    const agentWs = path.join(stateDir, "agent-shared");
    const root = path.join(agentWs, "fold"); // 0.2.2 shape: system root IS <ws>/fold
    seedLegacyContractFiles(root, "engram/inbox"); // indexed root = <ws>/fold/engram
    registerMemorySystem({
      slug: "shared-engram", workspace_path: agentWs, system_root: root,
      fold_project_id: "corpus-2", is_legacy_engram: true,
    });
    await seedWorkspace("ws-shared-row", agentWs, "corpus-2", "fold");

    foldMock.getProject.mockResolvedValue({ id: "corpus-2", slug: "mainws", root_path: root });

    const project = await attachFoldToMemorySystem("shared-engram");
    expect(project?.id).toBe("corpus-2");
    expect(foldMock.relocateProject).not.toHaveBeenCalled();
    expect(foldMock.createProject).not.toHaveBeenCalled();
    expect(getMemorySystem("shared-engram")?.fold_project).toBe("mainws");
  });

  it("adopts an existing workspace project over the exact same root instead of creating a twin", async () => {
    const { registerMemorySystem, getMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { attachFoldToMemorySystem } = await import("../../runtime/src/knowledge/fold-manager.js");

    const agentWs = path.join(stateDir, "agent-adopt");
    const root = path.join(agentWs, "fold");
    seedLegacyContractFiles(root, "inbox"); // indexed root = <ws>/fold exactly
    registerMemorySystem({
      slug: "adopt-engram", workspace_path: agentWs, system_root: root, is_legacy_engram: true,
    });
    await seedWorkspace("ws-adopt-row", agentWs, "corpus-3", "fold");

    foldMock.getProject.mockResolvedValue({ id: "corpus-3", slug: "agency", root_path: root });

    const project = await attachFoldToMemorySystem("adopt-engram");
    expect(project?.id).toBe("corpus-3");
    expect(foldMock.createProject).not.toHaveBeenCalled();
    const row = getMemorySystem("adopt-engram")!;
    expect(row.fold_project_id).toBe("corpus-3");
    expect(row.fold_project).toBe("agency");
  });

  it("refuses to heal a binding that names a different fold endpoint", async () => {
    const { registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { attachFoldToMemorySystem } = await import("../../runtime/src/knowledge/fold-manager.js");

    const ws = path.join(stateDir, "ws-ep");
    const root = path.join(ws, "memories", "kb-ep");
    seedContractFiles(root);
    registerMemorySystem({
      slug: "kb-ep", workspace_path: ws, system_root: root,
      fold_project: "kb-ep", fold_project_id: "ep-1",
      fold_endpoint_url: "https://other-fold.example",
    });

    await expect(attachFoldToMemorySystem("kb-ep")).rejects.toThrow(/fold_endpoint_mismatch/);
    expect(foldMock.getProject).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// getMemorySystemFoldStatus
// ---------------------------------------------------------------------------

describe("getMemorySystemFoldStatus", () => {
  it("carries fold's skipped-file counts beside the verdict, and leaves them null when stats fail", async () => {
    const { registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { getMemorySystemFoldStatus } = await import("../../runtime/src/knowledge/fold-manager.js");

    const ws = path.join(stateDir, "ws-skips");
    const root = path.join(ws, "memories", "kb-skips");
    seedContractFiles(root);
    registerMemorySystem({
      slug: "kb-skips", workspace_path: ws, system_root: root,
      fold_project: "kb-skips", fold_project_id: "sk-1",
    });
    foldMock.getProject.mockResolvedValue({
      id: "sk-1", slug: "kb-skips", root_path: path.join(root, "memory"), memory_count: 2,
    });
    foldMock.getProjectStats.mockResolvedValue({
      total_memories: 2, files_skipped: 3, skipped_by_reason: { tiny_file: 3 },
    });

    let s = await getMemorySystemFoldStatus("kb-skips");
    expect(s?.health).toBe("live");
    expect(s?.files_skipped).toBe(3);
    expect(s?.skipped_by_reason).toEqual({ tiny_file: 3 });

    // A stats failure must not change the binding verdict, only the counts.
    foldMock.getProjectStats.mockRejectedValue(new Error("stats down"));
    s = await getMemorySystemFoldStatus("kb-skips");
    expect(s?.health).toBe("live");
    expect(s?.files_skipped).toBeNull();
    expect(s?.skipped_by_reason).toBeNull();
  });

  it("classifies unbound / live / half_binding / dead_binding / stale_root", async () => {
    const { registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { getMemorySystemFoldStatus } = await import("../../runtime/src/knowledge/fold-manager.js");

    const ws = path.join(stateDir, "ws-status");
    const root = path.join(ws, "memories", "kb-status");
    seedContractFiles(root);
    registerMemorySystem({ slug: "kb-status", workspace_path: ws, system_root: root });

    expect((await getMemorySystemFoldStatus("kb-status"))?.health).toBe("unbound");

    registerMemorySystem({
      slug: "kb-status", workspace_path: ws, system_root: root,
      fold_project: "kb-status", fold_project_id: "st-1",
    });

    const memoryRoot = path.join(root, "memory");
    foldMock.getProject.mockResolvedValue({ id: "st-1", slug: "kb-status", root_path: memoryRoot, memory_count: 7 });
    let s = await getMemorySystemFoldStatus("kb-status");
    expect(s?.health).toBe("live");
    expect(s?.memory_count).toBe(7);

    // Half-binding: id only.
    registerMemorySystem({
      slug: "kb-status", workspace_path: ws, system_root: root,
      fold_project: null, fold_project_id: "st-1",
    });
    s = await getMemorySystemFoldStatus("kb-status");
    expect(s?.health).toBe("half_binding");

    foldMock.getProject.mockRejectedValue(new Error("project not found (404)"));
    s = await getMemorySystemFoldStatus("kb-status");
    expect(s?.health).toBe("dead_binding");

    foldMock.getProject.mockResolvedValue({ id: "st-1", slug: "kb-status", root_path: "/abandoned/home", memory_count: 0 });
    registerMemorySystem({
      slug: "kb-status", workspace_path: ws, system_root: root,
      fold_project: "kb-status", fold_project_id: "st-1",
    });
    s = await getMemorySystemFoldStatus("kb-status");
    expect(s?.health).toBe("stale_root");
  });

  it("marks a claimed corpus project containing the content as live + shared", async () => {
    const { registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { getMemorySystemFoldStatus } = await import("../../runtime/src/knowledge/fold-manager.js");

    const agentWs = path.join(stateDir, "agent-status-shared");
    const root = path.join(agentWs, "fold");
    seedLegacyContractFiles(root, "engram/inbox");
    registerMemorySystem({
      slug: "status-shared", workspace_path: agentWs, system_root: root,
      fold_project: "mainws2", fold_project_id: "corpus-4", is_legacy_engram: true,
    });
    await seedWorkspace("ws-status-shared", agentWs, "corpus-4", "fold");
    foldMock.getProject.mockResolvedValue({ id: "corpus-4", slug: "mainws2", root_path: root, memory_count: 42 });

    const s = await getMemorySystemFoldStatus("status-shared");
    expect(s?.health).toBe("live");
    expect(s?.shared_with_workspace).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// runFoldBindingHealSweep + runFoldEmptyIndexProbe
// ---------------------------------------------------------------------------

describe("runFoldBindingHealSweep", () => {
  it("heals rows, deletes the provably-safe orphan duplicate, reports the rest, and gates on a persisted marker", async () => {
    await wipeRegistry();
    const { registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { runFoldBindingHealSweep, readHealDb, FOLD_HEAL_VERSION } = await import("../../runtime/src/knowledge/fold-heal.js");

    const mainWs = fs.mkdtempSync(path.join(stateDir, "main-ws-"));
    const ws = path.join(stateDir, "ws-sweep");
    const root = path.join(ws, "memories", "kb-heal");
    seedContractFiles(root);
    fs.writeFileSync(path.join(root, "memory", "inbox", "note.md"), "x\n");
    registerMemorySystem({
      slug: "kb-heal", workspace_path: ws, system_root: root,
      fold_project: "kb-heal-mem", fold_project_id: "live-1",
    });

    const memoryRoot = path.join(root, "memory");
    foldMock.getProject.mockResolvedValue({ id: "live-1", slug: "kb-heal-mem", root_path: memoryRoot });
    foldMock.getProjectStats.mockResolvedValue({ total_memories: 2 });
    foldMock.listProjects.mockResolvedValue({
      projects: [
        { id: "live-1", slug: "kb-heal-mem", root_path: memoryRoot },
        // The 2ccc57dc shape: same root as a registered system, older slug,
        // no registry row claims it.
        { id: "orph-1", slug: "kb-heal", root_path: memoryRoot },
        // Unrelated orphan: report-only, never deleted.
        { id: "zz-1", slug: "random-project", root_path: "/nowhere/special" },
      ],
      total: 3,
    });
    foldMock.deleteProject.mockResolvedValue(undefined);

    const result = await runFoldBindingHealSweep({ mainWorkspace: mainWs });
    expect(result.ran).toBe(true);
    expect(result.healed).toContain("kb-heal");
    expect(result.orphansDeleted).toEqual([
      { id: "orph-1", slug: "kb-heal", root_path: memoryRoot, duplicate_of: "kb-heal" },
    ]);
    expect(foldMock.deleteProject).toHaveBeenCalledTimes(1);
    expect(foldMock.deleteProject).toHaveBeenCalledWith("orph-1");
    expect(result.orphansReported).toEqual([
      { id: "zz-1", slug: "random-project", root_path: "/nowhere/special" },
    ]);
    expect(readHealDb(mainWs)?.foldMemoryHealVersion).toBe(FOLD_HEAL_VERSION);

    // Second run: persisted marker short-circuits before any fold call.
    for (const fn of Object.values(foldMock)) fn.mockClear();
    const again = await runFoldBindingHealSweep({ mainWorkspace: mainWs });
    expect(again.ran).toBe(false);
    expect(again.reason).toBe("already_done");
    expect(foldMock.getProject).not.toHaveBeenCalled();
    expect(foldMock.listProjects).not.toHaveBeenCalled();
  });

  it("does not write the marker when the orphan sweep cannot reach fold", async () => {
    await wipeRegistry();
    const { runFoldBindingHealSweep, readHealDb } = await import("../../runtime/src/knowledge/fold-heal.js");
    const mainWs = fs.mkdtempSync(path.join(stateDir, "main-ws2-"));
    foldMock.listProjects.mockRejectedValue(new Error("connect ECONNREFUSED"));

    const result = await runFoldBindingHealSweep({ mainWorkspace: mainWs });
    expect(result.ran).toBe(false);
    expect(result.reason).toBe("orphan_sweep_failed");
    expect(readHealDb(mainWs)).toBeNull();
  });
});

describe("waitForFold", () => {
  it("returns true once fold answers health, false when it never does", async () => {
    const { waitForFold } = await import("../../runtime/src/knowledge/fold-heal.js");
    // Live tenant roll 2026-07-03: fold came up ~22s AFTER the sweep fired
    // and the whole roll-to-fix pass no-opped. The wait retries past that.
    foldMock.health
      .mockRejectedValueOnce(new Error("connect ECONNREFUSED"))
      .mockResolvedValue({ status: "healthy", version: "t", timestamp: "t" });
    expect(await waitForFold({ timeoutMs: 500, intervalMs: 10 })).toBe(true);

    foldMock.health.mockReset().mockRejectedValue(new Error("connect ECONNREFUSED"));
    expect(await waitForFold({ timeoutMs: 50, intervalMs: 10 })).toBe(false);
  });
});

describe("runFoldEmptyIndexProbe", () => {
  it("queues one incremental reindex for empty/behind indexes — memory systems and workspace corpora", async () => {
    await wipeRegistry();
    const { registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { runFoldEmptyIndexProbe } = await import("../../runtime/src/knowledge/fold-heal.js");

    // Memory system with a file and an empty index.
    const ws = path.join(stateDir, "ws-probe");
    const root = path.join(ws, "memories", "kb-probe");
    seedContractFiles(root);
    fs.writeFileSync(path.join(root, "memory", "inbox", "a.md"), "x\n");
    registerMemorySystem({
      slug: "kb-probe", workspace_path: ws, system_root: root,
      fold_project: "kb-probe", fold_project_id: "pr-1",
    });

    // Workspace corpus behind its file count (the Linode scout shape).
    const corpusWs = path.join(stateDir, "agent-probe");
    fs.mkdirSync(path.join(corpusWs, "fold"), { recursive: true });
    fs.writeFileSync(path.join(corpusWs, "fold", "one.md"), "1\n");
    fs.writeFileSync(path.join(corpusWs, "fold", "two.md"), "2\n");
    await seedWorkspace("ws-probe-row", corpusWs, "wp-1", "fold");

    foldMock.getProjectStats.mockImplementation(async (ref: string) =>
      ref === "pr-1" ? { total_memories: 0 } : { total_memories: 1 },
    );
    foldMock.reindexProject.mockResolvedValue({ job_id: "j9", status: "queued", message: "" });

    const result = await runFoldEmptyIndexProbe();
    expect(result.reindexed.sort()).toEqual(["memory-system:kb-probe", "workspace:ws-probe-row"]);
    expect(foldMock.reindexProject).toHaveBeenCalledWith("pr-1");
    expect(foldMock.reindexProject).toHaveBeenCalledWith("wp-1");
    expect(result.errors).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// runFoldNoChunksHeal — the one-time pre-0.5.50 skip-marker backlog heal
// ---------------------------------------------------------------------------

describe("runFoldNoChunksHeal", () => {
  it("deletes only no_chunks markers, queues one incremental reindex, and is once-per-instance", async () => {
    await wipeRegistry();
    const { registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { runFoldNoChunksHeal, readHealDb, healDbPath, FOLD_NO_CHUNKS_HEAL_VERSION } = await import("../../runtime/src/knowledge/fold-heal.js");

    const mainWs = path.join(stateDir, "main-nochunks-a");
    // Pre-existing binding-sweep marker must survive the merge.
    fs.mkdirSync(path.dirname(healDbPath(mainWs)), { recursive: true });
    fs.writeFileSync(
      healDbPath(mainWs),
      JSON.stringify({ foldMemoryHealVersion: 2, updatedAt: "2026-08-01T00:00:00Z" }) + "\n",
    );

    const ws = path.join(stateDir, "ws-nochunks-a");
    const root = path.join(ws, "memories", "kb-heal");
    seedContractFiles(root);
    registerMemorySystem({
      slug: "kb-heal", workspace_path: ws, system_root: root,
      fold_project: "kb-heal", fold_project_id: "ph-1",
    });
    await seedWorkspace("ws-heal-row", path.join(stateDir, "agent-nochunks"), "pw-1");

    foldMock.getProjectStats.mockImplementation(async (ref: string) =>
      ref === "ph-1"
        ? { total_memories: 5, skipped_by_reason: { no_chunks: 2, tiny_file: 1 } }
        : { total_memories: 3, skipped_by_reason: { tiny_file: 4 } },
    );
    foldMock.listMemories.mockResolvedValue({
      total: 4,
      memories: [
        { id: "m-marker-1", content: "(no indexable content)", metadata: { no_chunks: true } },
        { id: "m-real", content: "a real memory", metadata: {} },
        { id: "m-tiny", content: "(no indexable content)", metadata: { tiny_file: true } },
        { id: "m-marker-2", content: "(no indexable content)", metadata: { no_chunks: true } },
      ],
    });
    foldMock.deleteMemory.mockResolvedValue(undefined);
    foldMock.reindexProject.mockResolvedValue({ job_id: "j1", status: "queued", message: "" });

    const result = await runFoldNoChunksHeal({ mainWorkspace: mainWs, paceMs: 0 });
    expect(result.ran).toBe(true);
    // Both projects checked; only the one with no_chunks healed. tiny_file
    // markers are correct skips and MUST survive.
    expect(result.checked).toBe(2);
    expect(result.healed).toEqual([{ ref: "memory-system:kb-heal", markersDeleted: 2 }]);
    expect(result.errors).toEqual([]);
    expect(foldMock.deleteMemory.mock.calls.map((c) => c[1]).sort()).toEqual(["m-marker-1", "m-marker-2"]);
    expect(foldMock.reindexProject).toHaveBeenCalledTimes(1);
    // Incremental, never force: the whole point is that unchanged files
    // hash-skip and only the healed files re-embed.
    expect(foldMock.reindexProject).toHaveBeenCalledWith("ph-1");

    const db = readHealDb(mainWs);
    expect(db?.foldMemoryHealVersion).toBe(2);
    expect(db?.foldNoChunksHealVersion).toBe(FOLD_NO_CHUNKS_HEAL_VERSION);

    // Second run is a no-op: once per instance, whatever the fold state.
    foldMock.getProjectStats.mockClear();
    const again = await runFoldNoChunksHeal({ mainWorkspace: mainWs, paceMs: 0 });
    expect(again.ran).toBe(false);
    expect(again.reason).toBe("already_done");
    expect(foldMock.getProjectStats).not.toHaveBeenCalled();
  });

  it("records a per-project failure without stopping the pass, and still writes the marker", async () => {
    await wipeRegistry();
    const { registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { runFoldNoChunksHeal, readHealDb, FOLD_NO_CHUNKS_HEAL_VERSION } = await import("../../runtime/src/knowledge/fold-heal.js");

    const mainWs = path.join(stateDir, "main-nochunks-b");
    const ws = path.join(stateDir, "ws-nochunks-b");
    for (const slug of ["kb-bad", "kb-good"]) {
      const root = path.join(ws, "memories", slug);
      seedContractFiles(root);
      registerMemorySystem({
        slug, workspace_path: ws, system_root: root,
        fold_project: slug, fold_project_id: `p-${slug}`,
      });
    }

    foldMock.getProjectStats.mockImplementation(async (ref: string) => {
      if (ref === "p-kb-bad") throw new Error("fold hiccup");
      return { total_memories: 2, skipped_by_reason: { no_chunks: 1 } };
    });
    foldMock.listMemories.mockResolvedValue({
      total: 1,
      memories: [{ id: "m-1", content: "(no indexable content)", metadata: { no_chunks: true } }],
    });
    foldMock.deleteMemory.mockResolvedValue(undefined);
    foldMock.reindexProject.mockResolvedValue({ job_id: "j2", status: "queued", message: "" });

    const result = await runFoldNoChunksHeal({ mainWorkspace: mainWs, paceMs: 0 });
    expect(result.ran).toBe(true);
    expect(result.errors).toEqual([{ ref: "memory-system:kb-bad", error: "fold hiccup" }]);
    expect(result.healed).toEqual([{ ref: "memory-system:kb-good", markersDeleted: 1 }]);
    // Per-project errors are recorded, not fatal: the marker still lands so a
    // broken project cannot make every future boot re-run the pass.
    expect(readHealDb(mainWs)?.foldNoChunksHealVersion).toBe(FOLD_NO_CHUNKS_HEAL_VERSION);
    expect(readHealDb(mainWs)?.noChunksResult).toMatchObject({ checked: 2 });
  });
});

// Appended after the live v1 run on mai: fold caps list pages at 100 rows
// whatever limit the client requests, and v1's offset arithmetic assumed its
// requested size came back, so corpora past the cap healed only alternating
// blocks. This drives the heal against a server that caps pages well below
// the requested limit, with markers spread across pages.
describe("runFoldNoChunksHeal pagination", () => {
  it("finds every marker when the server caps pages below the requested limit", async () => {
    await wipeRegistry();
    const { registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { runFoldNoChunksHeal } = await import("../../runtime/src/knowledge/fold-heal.js");

    const mainWs = path.join(stateDir, "main-nochunks-c");
    const ws = path.join(stateDir, "ws-nochunks-c");
    const root = path.join(ws, "memories", "kb-paged");
    seedContractFiles(root);
    registerMemorySystem({
      slug: "kb-paged", workspace_path: ws, system_root: root,
      fold_project: "kb-paged", fold_project_id: "pp-1",
    });

    // Seven rows, markers at positions 0, 2, 3, 5 and 6; server serves at
    // most TWO rows per page regardless of the requested limit.
    const corpus = [0, 1, 2, 3, 4, 5, 6].map((i) => ({
      id: `m-${i}`,
      content: [0, 2, 3, 5, 6].includes(i) ? "(no indexable content)" : `real ${i}`,
      metadata: [0, 2, 3, 5, 6].includes(i) ? { no_chunks: true } : {},
    }));
    foldMock.getProjectStats.mockResolvedValue({
      total_memories: corpus.length,
      skipped_by_reason: { no_chunks: 5 },
    });
    foldMock.listMemories.mockImplementation(async (_ref: string, params?: { limit?: number; offset?: number }) => {
      const offset = params?.offset ?? 0;
      return { total: corpus.length, memories: corpus.slice(offset, offset + 2) };
    });
    foldMock.deleteMemory.mockResolvedValue(undefined);
    foldMock.reindexProject.mockResolvedValue({ job_id: "j3", status: "queued", message: "" });

    const result = await runFoldNoChunksHeal({ mainWorkspace: mainWs, paceMs: 0 });
    expect(result.healed).toEqual([{ ref: "memory-system:kb-paged", markersDeleted: 5 }]);
    expect(foldMock.deleteMemory.mock.calls.map((c) => c[1]).sort()).toEqual([
      "m-0", "m-2", "m-3", "m-5", "m-6",
    ]);
  });
});

// ---------------------------------------------------------------------------
// Workspace-corpus dead-binding heal (binding sweep v3)
// ---------------------------------------------------------------------------

describe("runFoldBindingHealSweep workspace dead bindings", () => {
  it("clears a binding only on a definitive 404, leaves transient failures and live bindings alone", async () => {
    await wipeRegistry();
    const { runFoldBindingHealSweep } = await import("../../runtime/src/knowledge/fold-heal.js");
    const { FoldApiError } = await import("../../runtime/src/knowledge/fold-client.js");
    const { getOrchestrationDb: getDb } = await import("../../runtime/src/easy-db/orchestration-store.js");

    const mainWs = path.join(stateDir, "main-wsdead-a");
    await seedWorkspace("ws-dead", path.join(stateDir, "corpus-dead"), "gone-1");
    await seedWorkspace("ws-flaky", path.join(stateDir, "corpus-flaky"), "flaky-1");
    await seedWorkspace("ws-live", path.join(stateDir, "corpus-live"), "live-1");

    foldMock.getProject.mockImplementation(async (ref: string) => {
      if (ref === "gone-1") {
        throw new FoldApiError({ status: 404, method: "GET", path: `/projects/${ref}`, message: "Project not found" });
      }
      if (ref === "flaky-1") {
        throw new FoldApiError({ status: 503, method: "GET", path: `/projects/${ref}`, message: "fold restarting" });
      }
      return { id: ref, slug: ref, root_path: "/x", memory_count: 1 };
    });
    foldMock.listProjects.mockResolvedValue({ projects: [] });

    const result = await runFoldBindingHealSweep({ mainWorkspace: mainWs });
    expect(result.ran).toBe(true);
    expect(result.workspaceBindingsCleared).toEqual([
      { id: "ws-dead", name: "ws-dead", foldProjectId: "gone-1" },
    ]);

    const rows = getDb()
      .prepare("SELECT id, foldProjectId FROM workspaces ORDER BY id")
      .all() as Array<{ id: string; foldProjectId: string | null }>;
    expect(rows).toEqual([
      { id: "ws-dead", foldProjectId: null },
      { id: "ws-flaky", foldProjectId: "flaky-1" },
      { id: "ws-live", foldProjectId: "live-1" },
    ]);
  });

  it("the v3 marker write preserves the no-chunks heal field", async () => {
    await wipeRegistry();
    const { runFoldBindingHealSweep, readHealDb, healDbPath, FOLD_HEAL_VERSION } =
      await import("../../runtime/src/knowledge/fold-heal.js");

    const mainWs = path.join(stateDir, "main-wsdead-b");
    fs.mkdirSync(path.dirname(healDbPath(mainWs)), { recursive: true });
    fs.writeFileSync(
      healDbPath(mainWs),
      JSON.stringify({ foldMemoryHealVersion: 2, foldNoChunksHealVersion: 2, updatedAt: "2026-08-17T00:00:00Z" }) + "\n",
    );
    foldMock.listProjects.mockResolvedValue({ projects: [] });

    const result = await runFoldBindingHealSweep({ mainWorkspace: mainWs });
    expect(result.ran).toBe(true);
    const db = readHealDb(mainWs);
    expect(db?.foldMemoryHealVersion).toBe(FOLD_HEAL_VERSION);
    expect(db?.foldNoChunksHealVersion).toBe(2);
  });
});
