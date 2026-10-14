import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// #704, the reading on mai -- a primary the rescan recovered for a re-forged
// agent took saves and answered no searches. The sweep registered the Space
// and stopped: no Fold project, and a registered Space without one is
// invisible to context_search whatever its access says (the 2026-07-04
// incident that made the attach mandatory on create). The rescan was the one
// registration path that skipped it. Now a Space the sweep DISCOVERED gets its
// Fold project from the tool, the way a created one does; a Space the sweep
// merely refreshed is not touched, and Fold not configured says nothing.
//
// Fold is doubled at the two functions the attach reaches, gated off by
// default so the no-Fold case is the real no-Fold path.

let stateDir: string;
const savedEnv: Record<string, string | undefined> = {};

const foldRuntime = vi.hoisted(() => ({
  configured: false,
  attach: vi.fn(),
  ensureIndexed: vi.fn(),
}));
vi.mock("../../runtime/src/knowledge/fold-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/knowledge/fold-client.js")>()),
  isFoldConfigured: () => foldRuntime.configured,
}));
vi.mock("../../runtime/src/knowledge/fold-manager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/knowledge/fold-manager.js")>()),
  attachFoldToMemorySystem: (...args: unknown[]) => foldRuntime.attach(...args),
  ensureMemorySystemIndexed: (...args: unknown[]) => foldRuntime.ensureIndexed(...args),
}));

beforeAll(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-rescan-fold-"));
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

beforeEach(() => {
  foldRuntime.configured = false;
  foldRuntime.attach.mockReset();
  foldRuntime.ensureIndexed.mockReset();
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

async function db(): Promise<DatabaseSync> {
  const { getOrchestrationDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");
  return getOrchestrationDb();
}

async function rescanTool() {
  const { createMemorySystemRescanTool } = await import("../../runtime/src/knowledge/memory-system-manage.js");
  return createMemorySystemRescanTool();
}

function seedAgentWorkspace(store: DatabaseSync, agentId: string, localPath: string): void {
  const now = new Date().toISOString();
  store
    .prepare(
      `INSERT INTO workspaces
         (id, slug, name, localPath, isDefault, isManual, isPinned,
          createdAt, updatedAt, agentId, kind)
       VALUES (?, ?, ?, ?, 0, 0, 0, ?, ?, ?, 'agent')`,
    )
    .run(`ws-${agentId}`, agentId, agentId, localPath, now, now, agentId);
}

/** A Memory Space folder as it is left on disk, with no registry row. */
function writeUnregisteredSpace(
  systemRoot: string,
  identity: { space_kind: "agent" | "shared"; owner_agent_id: string | null } | null,
): void {
  fs.mkdirSync(path.join(systemRoot, "memory", "inbox"), { recursive: true });
  fs.mkdirSync(path.join(systemRoot, "system"), { recursive: true });
  fs.writeFileSync(path.join(systemRoot, "README.md"), "# Left behind\n\nWhat the previous life remembered.\n");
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

describe("memory_system_rescan attaches Fold to what it discovered", () => {
  it("attaches once per discovered Space, queues the index, and says what each got", async () => {
    foldRuntime.configured = true;
    foldRuntime.attach.mockImplementation(async (slug: string) => ({
      id: `fp-${slug}`,
      slug: `${slug}-fold`,
      root_path: `/fold/${slug}`,
    }));
    foldRuntime.ensureIndexed.mockResolvedValue({ status: "reindex_queued", memory_count: 0, source_files: 2 });
    const workspace = path.join(stateDir, "ws-attach");
    seedAgentWorkspace(await db(), "attach", workspace);
    writeUnregisteredSpace(path.join(workspace, "memory"), { space_kind: "agent", owner_agent_id: "attach" });
    writeUnregisteredSpace(path.join(workspace, "memories", "attach-notes"), null);

    const first = (await (await rescanTool()).execute("t", {})) as Record<string, any>;

    expect(first.status).toBe("ok");
    expect(first.discovered).toEqual(expect.arrayContaining(["attach-mem", "attach-notes"]));
    expect(first.fold_attached).toEqual(
      expect.arrayContaining([
        {
          slug: "attach-mem",
          fold_project: "attach-mem-fold",
          fold_project_id: "fp-attach-mem",
          indexing: "reindex_queued",
        },
        {
          slug: "attach-notes",
          fold_project: "attach-notes-fold",
          fold_project_id: "fp-attach-notes",
          indexing: "reindex_queued",
        },
      ]),
    );
    expect(foldRuntime.attach).toHaveBeenCalledTimes(2);
    // Queued, not waited for: a sweep may find several.
    expect(foldRuntime.ensureIndexed).toHaveBeenCalledWith("attach-mem", { poll: false });
    expect(String(first.message)).toContain("Fold attached to");
    expect(String(first.message)).toContain("attach-mem (reindex_queued)");

    // The second sweep discovers nothing, so it touches Fold for nothing: the
    // attach is keyed on discovery, never on every registered row.
    foldRuntime.attach.mockClear();
    const second = (await (await rescanTool()).execute("t", {})) as Record<string, any>;
    expect(second.discovered).toEqual([]);
    expect(second.fold_attached).toBeUndefined();
    expect(foldRuntime.attach).not.toHaveBeenCalled();
  });

  it("reports an attach that failed, names the repair, and keeps the registration", async () => {
    const { getMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    foldRuntime.configured = true;
    foldRuntime.attach.mockRejectedValue(new Error("fold_slug_exhausted: no free Fold slug"));
    const workspace = path.join(stateDir, "ws-attach-fail");
    seedAgentWorkspace(await db(), "attachfail", workspace);
    writeUnregisteredSpace(path.join(workspace, "memory"), { space_kind: "agent", owner_agent_id: "attachfail" });

    const res = (await (await rescanTool()).execute("t", {})) as Record<string, any>;

    expect(res.status).toBe("ok");
    expect(res.discovered).toEqual(["attachfail-mem"]);
    expect(res.fold_attached).toEqual([
      {
        slug: "attachfail-mem",
        fold_project: null,
        fold_project_id: null,
        indexing: null,
        error: "fold_slug_exhausted: no free Fold slug",
      },
    ]);
    expect(String(res.message)).toContain("Fold NOT attached to attachfail-mem");
    expect(String(res.message)).toContain("memory_system_attach_fold");
    // The registration stands; only the index is missing.
    expect(getMemorySystem("attachfail-mem")?.owner_agent_id).toBe("attachfail");
    expect(foldRuntime.ensureIndexed).not.toHaveBeenCalled();
  });

  it("says nothing about Fold when Fold is not configured", async () => {
    const workspace = path.join(stateDir, "ws-nofold");
    seedAgentWorkspace(await db(), "nofold", workspace);
    writeUnregisteredSpace(path.join(workspace, "memory"), { space_kind: "agent", owner_agent_id: "nofold" });

    const res = (await (await rescanTool()).execute("t", {})) as Record<string, any>;

    expect(res.discovered).toEqual(["nofold-mem"]);
    expect(res.fold_attached).toBeUndefined();
    expect(String(res.message)).not.toContain("Fold");
    expect(foldRuntime.attach).not.toHaveBeenCalled();
  });
});
