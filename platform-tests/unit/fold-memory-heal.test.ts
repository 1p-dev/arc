import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closeOrchestrationDb as closeDb } from "../../runtime/src/player-one-db/orchestration-store.js";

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
//     orphan duplicate delete (the live 2ccc57dc case) + report-only default,
//     and the initial index fired ONLY for a binding the sweep itself made.
//   - the export guard over the two boot-time READINGS that have been removed:
//     the #681 empty-index probe (which reindexed off a health reading) and
//     `runFoldIndexReport` (which only logged; removed 2026-09-04).

let stateDir: string;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "fold-heal-"));
  for (const k of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "FOLD_URL", "FOLD_TOKEN", "FOLD_WORKSPACE_PREFIX"]) {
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
  serverStatus: vi.fn(),
  getProjectStatus: vi.fn(),
  getJob: vi.fn(),
  listJobs: vi.fn(),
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
  const { getOrchestrationDb: getDb, sqlParams } = await import("../../runtime/src/player-one-db/orchestration-store.js");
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
  const { getOrchestrationDb: getDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");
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

  it("reports waiting, not failure, when Fold has paused the job it queued", async () => {
    // fold#41 / Fold issue #39: a sustained provider outage PAUSES the job and
    // Fold resumes it itself when the provider recovers, keeping its
    // checkpoint. The attach used to answer "index verification FAILED ...
    // Search will find nothing until this is resolved" for exactly that state,
    // which is both wrong and an invitation to requeue work #681 forbids.
    const { ensureMemorySystemIndexed } = await import("../../runtime/src/knowledge/fold-manager.js");
    foldMock.getProjectStats.mockResolvedValue({ total_memories: 0 });
    foldMock.reindexProject.mockResolvedValue({ job_id: "j-paused", status: "queued", message: "" });
    foldMock.getJob.mockResolvedValue({
      id: "j-paused",
      job_type: "index_repo",
      status: "paused",
      blocked_reason: "provider_unavailable",
    });

    const out = await ensureMemorySystemIndexed("kb-idx", { poll: true, timeoutMs: 60, pollIntervalMs: 10 });

    expect(out.status).toBe("waiting");
    expect(out.job_id).toBe("j-paused");
    expect(out.error).toBeUndefined();
    expect(out.job?.waiting).toBe(true);
    expect(out.job?.blockedReason).toBe("provider_unavailable");
    // The reading is a reading: nothing was queued a second time.
    expect(foldMock.reindexProject).toHaveBeenCalledTimes(1);
  });

  it("reports indexing, with the job, while Fold's pass is still running", async () => {
    // 0.3.230 shakedown, lane 4 (229's A2 in a new shape): create-time verify
    // answered `verify_failed` while the job was `running`, and the space was
    // indexed 35 s later. Work in progress is not a failed verification.
    const { ensureMemorySystemIndexed } = await import("../../runtime/src/knowledge/fold-manager.js");
    foldMock.getProjectStats.mockResolvedValue({ total_memories: 0 });
    foldMock.reindexProject.mockResolvedValue({ job_id: "j-running", status: "queued", message: "" });
    foldMock.getJob.mockResolvedValue({
      id: "j-running",
      job_type: "index_repo",
      status: "running",
      processed_items: 3,
      total_items: 10,
      error: null,
    });

    const out = await ensureMemorySystemIndexed("kb-idx", { poll: true, timeoutMs: 60, pollIntervalMs: 10 });

    expect(out.status).toBe("indexing");
    expect(out.job_id).toBe("j-running");
    expect(out.error).toBeUndefined();
    expect(out.job?.phase).toBe("running");
    expect(out.job?.waiting).toBe(false);
    expect(foldMock.reindexProject).toHaveBeenCalledTimes(1);
  });

  it("keeps verify_failed when the job simply finished and left the index empty", async () => {
    // CONTROL for the case above: a completed job with per-file failures is a
    // real problem and must not be softened into "waiting".
    const { ensureMemorySystemIndexed } = await import("../../runtime/src/knowledge/fold-manager.js");
    foldMock.getProjectStats.mockResolvedValue({ total_memories: 0 });
    foldMock.reindexProject.mockResolvedValue({ job_id: "j-done", status: "queued", message: "" });
    foldMock.getJob.mockResolvedValue({
      id: "j-done",
      job_type: "index_repo",
      status: "completed",
      failed_items: 4,
      error: null,
    });

    const out = await ensureMemorySystemIndexed("kb-idx", { poll: true, timeoutMs: 60, pollIntervalMs: 10 });

    expect(out.status).toBe("verify_failed");
    expect(out.job?.failedItems).toBe(4);
    expect(out.error).toContain("4 file(s)");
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
// runFoldBindingHealSweep + the boot-reading export guard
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

  it("queues the initial index only for a binding it made, never off a count", async () => {
    await wipeRegistry();
    const { registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { runFoldBindingHealSweep } = await import("../../runtime/src/knowledge/fold-heal.js");
    const mainWs = fs.mkdtempSync(path.join(stateDir, "main-ws-init-"));
    const ws = path.join(stateDir, "ws-init");

    // Bound and healthy, and fold reports NOTHING indexed with files present.
    // Before #681 the sweep reindexed on that reading. It is a reading.
    const boundRoot = path.join(ws, "memories", "kb-bound");
    seedContractFiles(boundRoot);
    fs.writeFileSync(path.join(boundRoot, "memory", "inbox", "a.md"), "x\n");
    registerMemorySystem({
      slug: "kb-bound", workspace_path: ws, system_root: boundRoot,
      fold_project: "kb-bound", fold_project_id: "live-a",
    });
    // Bound to a project fold no longer has: the sweep creates a new one, and
    // a fresh local project gets no scan from fold, so THIS one is indexed.
    const deadRoot = path.join(ws, "memories", "kb-dead");
    seedContractFiles(deadRoot);
    fs.writeFileSync(path.join(deadRoot, "memory", "inbox", "a.md"), "x\n");
    registerMemorySystem({
      slug: "kb-dead", workspace_path: ws, system_root: deadRoot,
      fold_project: "kb-dead", fold_project_id: "dead-b",
    });

    const boundMemory = path.join(boundRoot, "memory");
    const deadMemory = path.join(deadRoot, "memory");
    foldMock.getProject.mockImplementation(async (ref: string) => {
      if (ref === "live-a") {
        return { id: "live-a", slug: "kb-bound", root_path: boundMemory, memory_count: 0 };
      }
      throw new Error("fold project not found (404)");
    });
    foldMock.getProjectStats.mockResolvedValue({ total_memories: 0 });
    foldMock.createProject.mockResolvedValue({ id: "new-b", slug: "kb-dead", root_path: deadMemory });
    foldMock.reindexProject.mockResolvedValue({ job_id: "j-init", status: "queued", message: "" });
    foldMock.listProjects.mockResolvedValue({
      projects: [
        { id: "live-a", slug: "kb-bound", root_path: boundMemory },
        { id: "new-b", slug: "kb-dead", root_path: deadMemory },
      ],
      total: 2,
    });

    const result = await runFoldBindingHealSweep({ mainWorkspace: mainWs });
    expect(result.healed.sort()).toEqual(["kb-bound", "kb-dead"]);
    expect(foldMock.reindexProject).toHaveBeenCalledTimes(1);
    expect(foldMock.reindexProject).toHaveBeenCalledWith("new-b");
  });

  it("never sweeps a duplicate that a Fold source somebody added still reaches", async () => {
    await wipeRegistry();
    const { registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { createManualFoldSource } = await import("../../runtime/src/context-sources/store.js");
    // As boot does: the one-time import from the old source store runs before any source is written.
    (await import("../../runtime/src/context-sources/service.js")).ensureContextSourceStoreReady();
    const { runFoldBindingHealSweep } = await import("../../runtime/src/knowledge/fold-heal.js");
    const mainWs = fs.mkdtempSync(path.join(stateDir, "main-ws-reached-"));
    const ws = path.join(stateDir, "ws-sweep-reached");
    const root = path.join(ws, "memories", "kb-reach");
    seedContractFiles(root);
    registerMemorySystem({
      slug: "kb-reach", workspace_path: ws, system_root: root,
      fold_project: "kb-reach-mem", fold_project_id: "live-r",
    });
    const memoryRoot = path.join(root, "memory");
    // The duplicate-slug shape the sweep deletes, except that a plain source reaches it.
    const duplicate = "9a8b7c6d-5e4f-4321-8fed-cba987654321";
    createManualFoldSource({ endpointUrl: "http://fold.test.invalid:3030", foldProjectId: duplicate, name: "Old", config: {} });
    foldMock.getProject.mockResolvedValue({ id: "live-r", slug: "kb-reach-mem", root_path: memoryRoot });
    foldMock.getProjectStats.mockResolvedValue({ total_memories: 1 });
    foldMock.listProjects.mockResolvedValue({
      projects: [
        { id: "live-r", slug: "kb-reach-mem", root_path: memoryRoot },
        { id: duplicate, slug: "kb-reach", root_path: memoryRoot },
      ],
      total: 2,
    });
    foldMock.deleteProject.mockResolvedValue(undefined);

    const result = await runFoldBindingHealSweep({ mainWorkspace: mainWs });
    expect(result.ran).toBe(true);
    expect(result.orphansDeleted).toEqual([]);
    expect(foldMock.deleteProject).not.toHaveBeenCalled();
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

describe("fold-heal reads nothing on boot for the sake of reading it", () => {
  // #681, 2026-09-03. The empty-index probe reindexed whenever fold reported
  // fewer memories than there were files under the root. That is not an
  // invariant (1p-dev/fold#41: a file chunks to several memories, a
  // stub file is skipped, a failed file yields none), so on the reference
  // install it re-queued the same eight projects every boot for nothing.
  // Operator ruling: no automatic reindex from ANY health reading.
  //
  // Its replacement, `runFoldIndexReport`, only logged -- and a report with no
  // reader is not worth a boot step. Operator ruling 2026-09-04: removed. The
  // index state is read ON DEMAND now, by the Memories page's Rescan
  // (`memory_systems.scan`) and by the Fold health surfaces
  // (`memory_systems.fold_status`, `fold.status`, `memory_system_get`), each
  // with its own suite. What stays here is the export guard over both: neither
  // shape may come back without a decision.

  it("exports neither the empty-index probe nor the boot index report", async () => {
    const mod = await import("../../runtime/src/knowledge/fold-heal.js");
    expect(Object.keys(mod)).not.toContain("runFoldEmptyIndexProbe");
    expect(Object.keys(mod)).not.toContain("runFoldIndexReport");
  });

  it("still exports the sweeps that DO act, and the readiness wait", async () => {
    const mod = await import("../../runtime/src/knowledge/fold-heal.js");
    expect(Object.keys(mod)).toEqual(
      expect.arrayContaining(["runFoldBindingHealSweep", "runFoldNoChunksHeal", "waitForFold"]),
    );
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
    const { getOrchestrationDb: getDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");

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

// ---------------------------------------------------------------------------
// pendingFoldProjectForMemorySystem -- the preflight the operator-facing
// deletes ask before they put the question (operator ruling, 2026-09-04:
// "deleting a memory space should ask whether or not to delete fold also").
// It answers null for every state in which `delete_fold_project: true` would
// remove nothing, because a question about a project that would be kept anyway
// has a false premise: the operator would be told an index is about to go, say
// yes, and nothing would happen.
// ---------------------------------------------------------------------------

/**
 * The index a Space's delete may remove is only one the instance made for it
 * (private-repo memory-space-providers section 10: an index the instance
 * did not make is never deleted from here). This records it as made, for a
 * Space registered here or, with no row yet, a bare one.
 */
async function indexMadeHere(slug: string, projectId: string): Promise<void> {
  const { getOrchestrationDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");
  const { recordInstanceMemorySpaceLevel } = await import("../../runtime/src/memory-space-registry/level.js");
  const { recordMemorySpaceIndexMade } = await import("../../runtime/src/memory-space-registry/index-made.js");
  const db = getOrchestrationDb();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO memory_systems (slug, workspace_path, system_root, fold_project_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(slug, path.join(stateDir, slug), path.join(stateDir, slug, "memory"), projectId, now, now);
  const { memory_id } = db.prepare("SELECT memory_id FROM memory_systems WHERE slug = ?").get(slug) as {
    memory_id: string;
  };
  recordInstanceMemorySpaceLevel({ slug, memory_id });
  recordMemorySpaceIndexMade(memory_id, projectId);
}

describe("pendingFoldProjectForMemorySystem", () => {
  it("names the project and its size for a Space that owns its index", async () => {
    const { registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { pendingFoldProjectForMemorySystem } = await import("../../runtime/src/knowledge/fold-manager.js");

    const root = path.join(stateDir, "ws-pending", "memories", "kb-pending");
    seedContractFiles(root);
    registerMemorySystem({
      slug: "kb-pending", workspace_path: path.join(stateDir, "ws-pending"), system_root: root,
      fold_project: "kb-pending", fold_project_id: "pend-1",
    });
    await indexMadeHere("kb-pending", "pend-1");
    foldMock.getProject.mockResolvedValue({ id: "pend-1", slug: "kb-pending-idx", memory_count: 1204 });

    const pending = await pendingFoldProjectForMemorySystem({
      slug: "kb-pending", fold_project: "kb-pending", fold_project_id: "pend-1",
    });

    // The project's own slug, not the row's copy of it: the operator is about
    // to be shown a name they can find on the Fold server.
    expect(pending).toEqual({ project: "kb-pending-idx", project_id: "pend-1", memory_count: 1204 });
    expect(foldMock.getProject).toHaveBeenCalledWith("pend-1");
  });

  it("asks nothing for an unbound Space", async () => {
    const { pendingFoldProjectForMemorySystem } = await import("../../runtime/src/knowledge/fold-manager.js");

    expect(
      await pendingFoldProjectForMemorySystem({ slug: "kb-none", fold_project: null, fold_project_id: null }),
    ).toBeNull();
    expect(foldMock.getProject).not.toHaveBeenCalled();
  });

  it("asks nothing about an index another Space still claims", async () => {
    const { registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { pendingFoldProjectForMemorySystem } = await import("../../runtime/src/knowledge/fold-manager.js");

    const keeperRoot = path.join(stateDir, "ws-pending", "memories", "kb-keeper");
    seedContractFiles(keeperRoot);
    registerMemorySystem({
      slug: "kb-keeper", workspace_path: path.join(stateDir, "ws-pending"), system_root: keeperRoot,
      fold_project: "shared-corpus", fold_project_id: "shared-1",
    });

    // Deleting this row would leave the project alone (it is kb-keeper's index
    // too), so there is nothing to ask about and Fold is never called.
    expect(
      await pendingFoldProjectForMemorySystem({
        slug: "kb-sharer", fold_project: "shared-corpus", fold_project_id: "shared-1",
      }),
    ).toBeNull();
    expect(foldMock.getProject).not.toHaveBeenCalled();
  });

  it("asks nothing about a project Fold no longer has", async () => {
    const { pendingFoldProjectForMemorySystem } = await import("../../runtime/src/knowledge/fold-manager.js");
    foldMock.getProject.mockRejectedValue(new Error("Fold API error (404): project not found"));

    expect(
      await pendingFoldProjectForMemorySystem({
        slug: "kb-gone", fold_project: "kb-gone", fold_project_id: "gone-1",
      }),
    ).toBeNull();
  });

  it("still asks when Fold will not give the size", async () => {
    const { pendingFoldProjectForMemorySystem } = await import("../../runtime/src/knowledge/fold-manager.js");
    foldMock.getProject.mockRejectedValue(new Error("Fold API error (503): maintenance"));
    await indexMadeHere("kb-flaky", "flaky-9");

    // The binding on the row is the fact that makes the question worth asking.
    // A Fold that will not answer costs the count, never the question -- the
    // alternative is deleting an index the operator was never told about.
    expect(
      await pendingFoldProjectForMemorySystem({
        slug: "kb-flaky", fold_project: "kb-flaky-idx", fold_project_id: "flaky-9",
      }),
    ).toEqual({ project: "kb-flaky-idx", project_id: "flaky-9", memory_count: null });
  });
});

// ---------------------------------------------------------------------------
// deleteFoldProjectForMemorySystem: the catalogue row goes with the project
//
// F11, tenant-1a2b3c4e 2026-09-04. Deleting a Memory Space with
// `delete_fold_project: true` removed the Fold project and left the
// `fold_sources` row pointing at it. The row is protected from the
// availability sweep only while the Space exists, so the delete manufactured a
// stale source: seven `project_missing` rows on that tenant, one of them
// created by the very run that found them.
// ---------------------------------------------------------------------------

describe("deleteFoldProjectForMemorySystem", () => {
  it("never deletes an index the instance did not make, and asks nothing about it, even under the slug the instance gives one", async () => {
    const { registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { listMemorySpaces } = await import("../../runtime/src/memory-space-registry/registry.js");
    const { deleteFoldProjectForMemorySystem, pendingFoldProjectForMemorySystem } =
      await import("../../runtime/src/knowledge/fold-manager.js");
    await wipeRegistry();
    const root = path.join(stateDir, "ws-adopted", "memories", "kb-adopted");
    seedContractFiles(root);
    // Bound to a project someone else made, as memory_systems.set_fold_project
    // binds any, that carries the very slug the instance would give an index
    // it made for this Space: the slug proves nothing.
    const input = {
      slug: "kb-adopted", workspace_path: path.join(stateDir, "ws-adopted"), system_root: root,
      fold_project: "kb-adopted-mem", fold_project_id: "theirs-1",
    };
    registerMemorySystem(input);
    // Registered again and read again, as a rescan and a page do: neither makes it the instance's.
    registerMemorySystem(input);
    listMemorySpaces();
    foldMock.getProject.mockResolvedValue({ id: "theirs-1", slug: "kb-adopted-mem", memory_count: 9 });
    foldMock.deleteProject.mockResolvedValue(undefined);
    const binding = { slug: "kb-adopted", fold_project: "kb-adopted-mem", fold_project_id: "theirs-1" };

    expect(await pendingFoldProjectForMemorySystem(binding)).toBeNull();
    expect(await deleteFoldProjectForMemorySystem(binding)).toEqual({
      deleted: false,
      reason: "not made by this instance",
      project: "theirs-1",
    });
    expect(foldMock.deleteProject).not.toHaveBeenCalled();
  });

  it("never deletes an index it made that a Fold source somebody added still reaches", async () => {
    const { createManualFoldSource } = await import("../../runtime/src/context-sources/store.js");
    // As boot does: the one-time import from the old source store runs before any source is written.
    (await import("../../runtime/src/context-sources/service.js")).ensureContextSourceStoreReady();
    const { deleteFoldProjectForMemorySystem } = await import("../../runtime/src/knowledge/fold-manager.js");
    await wipeRegistry();
    const project = "0e1d2c3b-4a59-4687-9a1b-2c3d4e5f6a7b";
    await indexMadeHere("kb-reached", project);
    // A plain source on the same project, added by an agent or by hand.
    createManualFoldSource({
      endpointUrl: "http://fold.test.invalid:3030",
      foldProjectId: project,
      name: "Reached",
      config: {},
    });
    foldMock.deleteProject.mockResolvedValue(undefined);
    expect(
      await deleteFoldProjectForMemorySystem({ slug: "kb-reached", fold_project: "kb-reached", fold_project_id: project }),
    ).toMatchObject({ deleted: false, reason: expect.stringMatching(/^shared with fold-source:/) });
    expect(foldMock.deleteProject).not.toHaveBeenCalled();
  });

  it("never deletes, under a Space's slug, an index the registry has no record of", async () => {
    const { deleteFoldProjectForMemorySystem } = await import("../../runtime/src/knowledge/fold-manager.js");
    await wipeRegistry();
    foldMock.deleteProject.mockResolvedValue(undefined);
    // A caller-supplied slug and binding that name no registered Space.
    expect(
      await deleteFoldProjectForMemorySystem({ slug: "Kb-Ghost", fold_project: "kb-ghost", fold_project_id: "ghost-1" }),
    ).toMatchObject({ deleted: false, reason: "not made by this instance" });
    expect(foldMock.deleteProject).not.toHaveBeenCalled();
  });

  /** A row shaped like the sync's own upsert (`readEndpointProjects`). */
  async function seedFoldSource(slug: string, projectId: string): Promise<void> {
    const { upsertSource } = await import("../../runtime/src/context-sources/service.js");
    upsertSource({
      id: `fold:${slug}`,
      type: "fold",
      name: slug,
      config: { slug, projectId, url: "http://fold.test.invalid:3030", tokenVar: "FOLD_TOKEN" },
    });
  }

  it("removes the source row that pointed at the project it deleted", async () => {
    const { deleteFoldProjectForMemorySystem } = await import("../../runtime/src/knowledge/fold-manager.js");
    const { getSource } = await import("../../runtime/src/context-sources/service.js");
    await wipeRegistry();
    await seedFoldSource("kb-src-del", "src-del-1");
    await seedFoldSource("kb-src-keep", "src-keep-1");
    await indexMadeHere("kb-src-del", "src-del-1");
    foldMock.deleteProject.mockResolvedValue(undefined);

    // Before: both rows are readable, so the reader is known to work here.
    expect(getSource("fold:kb-src-del")).toBeTruthy();
    expect(getSource("fold:kb-src-keep")).toBeTruthy();

    const outcome = await deleteFoldProjectForMemorySystem({
      slug: "kb-src-del",
      fold_project: "kb-src-del",
      fold_project_id: "src-del-1",
    });

    expect(outcome).toEqual({ deleted: true, project: "src-del-1" });
    expect(foldMock.deleteProject).toHaveBeenCalledWith("src-del-1");
    expect(getSource("fold:kb-src-del")).toBeNull();
    // The control: the same reader still finds the other row, so the null
    // above is a reading rather than a dead query or a wiped table.
    expect(getSource("fold:kb-src-keep")).toBeTruthy();
  });

  it("leaves the row alone when the project is not deleted", async () => {
    const { registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { deleteFoldProjectForMemorySystem } = await import("../../runtime/src/knowledge/fold-manager.js");
    const { getSource } = await import("../../runtime/src/context-sources/service.js");
    await wipeRegistry();
    await seedFoldSource("kb-src-shared", "src-shared-1");

    // Another Space is bound to the same project, so the project is someone
    // else's index and is kept -- and so is the row that points at it.
    const keeperRoot = path.join(stateDir, "ws-src", "memories", "kb-src-keeper");
    seedContractFiles(keeperRoot);
    registerMemorySystem({
      slug: "kb-src-keeper",
      workspace_path: path.join(stateDir, "ws-src"),
      system_root: keeperRoot,
      fold_project: "kb-src-shared",
      fold_project_id: "src-shared-1",
    });

    const outcome = await deleteFoldProjectForMemorySystem({
      slug: "kb-src-sharer",
      fold_project: "kb-src-shared",
      fold_project_id: "src-shared-1",
    });

    expect(outcome.deleted).toBe(false);
    expect(foldMock.deleteProject).not.toHaveBeenCalled();
    expect(getSource("fold:kb-src-shared")).toBeTruthy();
  });

  it("keeps the row when Fold refuses to delete the project", async () => {
    const { deleteFoldProjectForMemorySystem } = await import("../../runtime/src/knowledge/fold-manager.js");
    const { getSource } = await import("../../runtime/src/context-sources/service.js");
    await wipeRegistry();
    await seedFoldSource("kb-src-down", "src-down-1");
    foldMock.deleteProject.mockRejectedValue(new Error("Fold API error (503): maintenance"));

    const outcome = await deleteFoldProjectForMemorySystem({
      slug: "kb-src-down",
      fold_project: "kb-src-down",
      fold_project_id: "src-down-1",
    });

    // The project survived, so the row still describes something real.
    expect(outcome.deleted).toBe(false);
    expect(getSource("fold:kb-src-down")).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// foldDetach: the workspace corpus row goes with the workspace corpus project
//
// The same defect as F11, one path over. Agent teardown deletes a Fold project
// in two places: step 6 through `deleteFoldProjectForMemorySystem` (the Space's
// project, fixed by F11) and step 2 through `foldDetach` (the agent's
// workspace-corpus project, which is slugged by the workspace/agent id). Step 2
// deleted the project and left the `fold_sources` row pointing at it; the row
// is held back from the availability sweep only while a `workspaces` row still
// carries the project id, so the protection lapsed when teardown dropped that
// row and the delete manufactured a stale source. Read on mai after
// `agent_delete mtest189-helper`: `fold:mtest189-helper` still in
// orchestration.db with the step reporting ok.
// ---------------------------------------------------------------------------

describe("foldDetach", () => {
  /** A row shaped like the catalogue sync's own upsert (`readEndpointProjects`). */
  async function seedFoldSource(slug: string, projectId: string): Promise<void> {
    const { upsertSource } = await import("../../runtime/src/context-sources/service.js");
    upsertSource({
      id: `fold:${slug}`,
      type: "fold",
      name: slug,
      config: { slug, projectId, url: "http://fold.test.invalid:3030", tokenVar: "FOLD_TOKEN" },
    });
  }

  async function readWorkspaceBinding(id: string): Promise<string | null | undefined> {
    const { getOrchestrationDb: getDb, sqlParams } = await import("../../runtime/src/player-one-db/orchestration-store.js");
    const row = getDb()
      .prepare("SELECT foldProjectId FROM workspaces WHERE id = ?")
      .get(...sqlParams(id)) as { foldProjectId?: string | null } | undefined;
    return row?.foldProjectId ?? null;
  }

  it("removes the catalogue row that pointed at the project it deleted", async () => {
    const { foldDetach } = await import("../../runtime/src/knowledge/fold-manager.js");
    const { getSource } = await import("../../runtime/src/context-sources/service.js");
    await wipeRegistry();
    await seedWorkspace("ws-detach", path.join(stateDir, "ws-detach"), "wsp-del-1", "fold");
    await seedFoldSource("ws-detach-corpus", "wsp-del-1");
    await seedFoldSource("ws-detach-keeper", "wsp-keep-1");
    foldMock.getProject.mockResolvedValue({ id: "wsp-del-1", root_path: path.join(stateDir, "ws-detach", "fold") });
    foldMock.deleteProject.mockResolvedValue(undefined);

    // Before: both rows are readable, so the reader is known to work here.
    expect(getSource("fold:ws-detach-corpus")).toBeTruthy();
    expect(getSource("fold:ws-detach-keeper")).toBeTruthy();

    const out = await foldDetach("ws-detach");

    expect(out.detached).toBe(true);
    expect(out.projectDeleted).toBe(true);
    expect(foldMock.deleteProject).toHaveBeenCalledWith("wsp-del-1");
    expect(getSource("fold:ws-detach-corpus")).toBeNull();
    // The control: the same reader still finds the other row, so the null
    // above is a reading rather than a dead query or a wiped table.
    expect(getSource("fold:ws-detach-keeper")).toBeTruthy();
    expect(await readWorkspaceBinding("ws-detach")).toBeNull();
  });

  it("never deletes a project a Space adopted or a Fold source reaches: only the workspace's binding goes", async () => {
    const { foldDetach } = await import("../../runtime/src/knowledge/fold-manager.js");
    const { registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { createManualFoldSource } = await import("../../runtime/src/context-sources/store.js");
    // As boot does: the one-time import from the old source store runs before any source is written.
    (await import("../../runtime/src/context-sources/service.js")).ensureContextSourceStoreReady();
    await wipeRegistry();
    foldMock.deleteProject.mockResolvedValue(undefined);

    // A Space that adopted the workspace's corpus project (adoptWorkspaceProjectForRoot).
    const adopted = path.join(stateDir, "ws-detach-adopted");
    await seedWorkspace("ws-detach-adopted", adopted, "wsp-adopted-1", "fold");
    seedLegacyContractFiles(path.join(adopted, "fold"), "inbox");
    registerMemorySystem({
      slug: "detach-adopted-engram", workspace_path: adopted, system_root: path.join(adopted, "fold"),
      fold_project: "ws-detach-adopted", fold_project_id: "wsp-adopted-1",
    });
    const kept = await foldDetach("ws-detach-adopted");
    expect(kept).toMatchObject({ projectDeleted: false, reason: "kept: shared with memory-system:detach-adopted-engram" });

    // A plain Fold source somebody added on the workspace's project.
    const reached = "7c6b5a49-3827-4615-a4b3-c2d1e0f9a8b7";
    await seedWorkspace("ws-detach-reached", path.join(stateDir, "ws-detach-reached"), reached, "fold");
    createManualFoldSource({ endpointUrl: "http://fold.test.invalid:3030", foldProjectId: reached, name: "Corpus", config: {} });
    const alsoKept = await foldDetach("ws-detach-reached");
    expect(alsoKept).toMatchObject({ projectDeleted: false, reason: expect.stringMatching(/^kept: shared with fold-source:/) });

    expect(foldMock.deleteProject).not.toHaveBeenCalled();
    expect(await readWorkspaceBinding("ws-detach-adopted")).toBeNull();
    expect(await readWorkspaceBinding("ws-detach-reached")).toBeNull();
  });

  it("keeps the row when Fold refuses to delete the project, and still clears the binding", async () => {
    const { foldDetach } = await import("../../runtime/src/knowledge/fold-manager.js");
    const { getSource } = await import("../../runtime/src/context-sources/service.js");
    await wipeRegistry();
    await seedWorkspace("ws-detach-down", path.join(stateDir, "ws-detach-down"), "wsp-down-1", "fold");
    await seedFoldSource("ws-detach-down-corpus", "wsp-down-1");
    foldMock.getProject.mockResolvedValue({ id: "wsp-down-1", root_path: path.join(stateDir, "ws-detach-down", "fold") });
    foldMock.deleteProject.mockRejectedValue(new Error("Fold API error (503): maintenance"));

    const out = await foldDetach("ws-detach-down");

    // The project survived, so the row still describes something real. The
    // local clear is unchanged: detach has always cleared the columns whatever
    // Fold said, and a workspace deletion must not hang on Fold being up.
    expect(out.projectDeleted).toBe(false);
    expect(out.reason).toContain("503");
    expect(getSource("fold:ws-detach-down-corpus")).toBeTruthy();
    expect(await readWorkspaceBinding("ws-detach-down")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// fold_relocate re-points only an index the instance made for the Space and
// nothing else here holds: the rule the attach's heal follows (section 10,
// "One registry"). Review, 2026-11-20: it re-pointed any bound project.
// ---------------------------------------------------------------------------

describe("relocateFoldForMemorySystem re-points only an index made here that nothing else holds", () => {
  /** A Space moved to a new root, its files there, bound to `projectId`. */
  async function movedSpace(slug: string, projectId: string): Promise<{ root: string; moved: string; ws: string }> {
    const { registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const ws = path.join(stateDir, `ws-${slug}`);
    const root = path.join(ws, "memories", slug);
    const moved = path.join(ws, "moved", slug);
    seedContractFiles(root);
    seedContractFiles(moved);
    registerMemorySystem({ slug, workspace_path: ws, system_root: root, fold_project: slug, fold_project_id: projectId });
    foldMock.relocateProject.mockResolvedValue({
      project: { id: projectId, slug, root_path: path.join(moved, "memory") },
      job_id: null,
    });
    return { root, moved, ws };
  }

  it("refuses a project a Workspace holds, with the step, and changes nothing", async () => {
    const { relocateFoldForMemorySystem } = await import("../../runtime/src/knowledge/fold-manager.js");
    const { getMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const projectId = "0f3e2d1c-1111-4aaa-8bbb-000000000001";
    const space = await movedSpace("kb-reloc-claimed", projectId);
    await indexMadeHere("kb-reloc-claimed", projectId);
    await seedWorkspace("ws-reloc-claim", path.join(stateDir, "agent-reloc"), projectId, "fold");

    await expect(
      relocateFoldForMemorySystem({ slug: "kb-reloc-claimed", newSystemRoot: space.moved }),
    ).rejects.toThrow(/^fold_relocate_claimed: .*shared with workspace:ws-reloc-claim.*memory_system_attach_fold slug=kb-reloc-claimed/s);
    expect(foldMock.relocateProject).not.toHaveBeenCalled();
    expect(getMemorySystem("kb-reloc-claimed")?.system_root).toBe(space.root);
  });

  it("refuses a project the instance did not make for the Space, naming the new root in the step", async () => {
    const { relocateFoldForMemorySystem } = await import("../../runtime/src/knowledge/fold-manager.js");
    const projectId = "0f3e2d1c-2222-4aaa-8bbb-000000000002";
    const space = await movedSpace("kb-reloc-adopted", projectId);

    await expect(
      relocateFoldForMemorySystem({ slug: "kb-reloc-adopted", newSystemRoot: space.moved }),
    ).rejects.toThrow(`system_root=${space.moved}`);
    await expect(
      relocateFoldForMemorySystem({ slug: "kb-reloc-adopted", newSystemRoot: space.moved }),
    ).rejects.toThrow(/^fold_relocate_not_made_here: /);
    expect(foldMock.relocateProject).not.toHaveBeenCalled();
  });

  it("re-points the Space's own index and keeps its binding", async () => {
    const { relocateFoldForMemorySystem } = await import("../../runtime/src/knowledge/fold-manager.js");
    const { getMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const projectId = "0f3e2d1c-3333-4aaa-8bbb-000000000003";
    const space = await movedSpace("kb-reloc-own", projectId);
    await indexMadeHere("kb-reloc-own", projectId);

    await relocateFoldForMemorySystem({ slug: "kb-reloc-own", newSystemRoot: space.moved });
    expect(foldMock.relocateProject).toHaveBeenCalledWith(projectId, expect.anything());
    expect(getMemorySystem("kb-reloc-own")).toMatchObject({ system_root: space.moved, fold_project_id: projectId });
  });
});
