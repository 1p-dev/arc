import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb } from "../../runtime/src/player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "player-one/plugin-sdk/projects";
import {
  readSettingsForSleep,
  zonePolicyForPath,
} from "../../runtime/src/knowledge/memory-systems.js";
import { bulkMembership, createProject, setSessionProjectId } from "player-one/plugin-sdk/projects";

// The player-one-support-kb incident (2026-07-03, tenant-1a2b3c4e): a memory system
// created once before its owner agent existed (→ shared home) and once after
// (→ agent workspace) ended up with its registry row pointing at the new home,
// its Fold project indexing the abandoned one, its binding slug wiped, the
// attach tool refusing to repair ("already bound"), and the boot scan flipping
// the row back to the orphan every sweep. Four fixes, tested here:
//   1. create passes fold_project only when explicitly given (no binding wipe)
//   2. create refreshes an existing system IN PLACE (placement never re-derived)
//   3. attachFoldToMemorySystem verifies + heals (stale root, dead project,
//      half-binding) instead of blindly no-oping
//   4. the scan sweep skips duplicate copies whose slug is live elsewhere

let stateDir: string;
const savedEnv: Record<string, string | undefined> = {};

// One state dir for the whole file: db.ts caches its handle per process.
beforeAll(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mem-rebind-"));
  for (const k of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "FOLD_URL", "FOLD_WORKSPACE_PREFIX"]) {
    savedEnv[k] = process.env[k];
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  delete process.env.PLAYER_ONE_CONFIG_PATH;
  delete process.env.FOLD_WORKSPACE_PREFIX;
  process.env.FOLD_URL = "http://fold.test.invalid:3030";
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
// Fold client mock (fix 3 exercises attach/relocate/create against it)
// ---------------------------------------------------------------------------

const foldMock = {
  getProject: vi.fn(),
  relocateProject: vi.fn(),
  createProject: vi.fn(),
};

vi.mock("../../runtime/src/knowledge/fold-client.js", () => ({
  isFoldConfigured: () => true,
  getFoldClient: () => foldMock,
}));

beforeEach(() => {
  foldMock.getProject.mockReset();
  foldMock.relocateProject.mockReset();
  foldMock.createProject.mockReset();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function seedContractFiles(systemRoot: string): void {
  fs.mkdirSync(path.join(systemRoot, "system"), { recursive: true });
  fs.mkdirSync(path.join(systemRoot, "memory", "inbox"), { recursive: true });
  fs.writeFileSync(path.join(systemRoot, "README.md"), "# Test system\n\nPurpose line.\n");
  fs.writeFileSync(path.join(systemRoot, "READ.md"), "read\n");
  fs.writeFileSync(path.join(systemRoot, "WRITE.md"), "write\n");
  fs.writeFileSync(
    path.join(systemRoot, "system", "access.json"),
    JSON.stringify({
      audience: "internal",
      owners: ["main"],
      agents: { "*": { r: true, w: true, s: true }, main: { r: true, w: true, s: true } },
    }, null, 2),
  );
}

const CREATE_BODY = {
  audience: "internal",
  connection_scope: "project",
  link_policy: "use",
  title: "Test system",
  readme: "# Test system\n\nPurpose line.",
  // Legacy callers may still send their old guessed shape. New creation must
  // ignore it and let Engram derive the real taxonomy from admitted material.
  read: "read rules",
  write: "write rules",
  categories: ["general"],
  extra_folders: ["events"],
  style_skill: "memory-style-wiki",
  include_suggestions: true,
};

// ---------------------------------------------------------------------------
// Fixes 1 + 2 — create tool re-create semantics
// ---------------------------------------------------------------------------

describe("memory_system_create re-create semantics", () => {
  it("fails without a title, and writes the title as the README's leading # heading", async () => {
    const { createMemorySystemCreateTool } = await import("../../runtime/src/knowledge/memory-system-create.js");
    const { getMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const tool = createMemorySystemCreateTool();
    const wsT = path.join(stateDir, "ws-title");

    // Missing title -> hard error (no memory created).
    const { title: _omit, ...noTitle } = CREATE_BODY;
    const missing = await tool.execute("t", { slug: "kb-notitle", workspace_path: wsT, ...noTitle }) as any;
    expect(missing.status).toBe("error");
    expect(missing.error).toBe("missing_title");

    // A README that leads with a section heading still ends up titled from the
    // title param (never "Summary").
    const created = await tool.execute("t", {
      slug: "kb-titled",
      workspace_path: wsT,
      ...CREATE_BODY,
      title: "Acme Support KB",
      readme: "## Summary\n\nremembers support answers.\n",
    }) as any;
    expect(created.status).toBe("ok");
    const row = getMemorySystem("kb-titled") as any;
    expect(row?.title).toBe("Acme Support KB");
    expect(row?.summary).toBe("remembers support answers.");
    // Linked by the space's registry id, its memory_id.
    expect(bulkMembership("memory")[row.memory_id]).toEqual([DEFAULT_PROJECT_ID]);

    const root = path.join(wsT, "memories", "kb-titled");
    expect(fs.readdirSync(path.join(root, "memory")).sort()).toEqual(["inbox", "library"]);
    expect(fs.existsSync(path.join(root, "memory", "concepts"))).toBe(false);
    expect(fs.existsSync(path.join(root, "memory", "events"))).toBe(false);
    expect(fs.existsSync(path.join(root, "memory", "user"))).toBe(false);
    expect(fs.existsSync(path.join(root, "suggestions"))).toBe(false);
    expect(fs.readFileSync(path.join(root, "WRITE.md"), "utf8").split(/\r?\n/, 1)[0]).toBe(
      "new engram space, not slept yet",
    );
    expect(fs.readFileSync(path.join(root, "SUMMARY.md"), "utf8")).toBe(
      "remembers support answers.\n",
    );
    const read = fs.readFileSync(path.join(root, "READ.md"), "utf8");
    const write = fs.readFileSync(path.join(root, "WRITE.md"), "utf8");
    const recall = fs.readFileSync(path.join(root, "RECALL.md"), "utf8");
    expect(read).toContain("remembers support answers.");
    expect(read).toContain("Remember durable information here when it fits this description");
    expect(read).toContain("Recall this Space when that knowledge may help");
    expect(read).toContain("[RECALL.md](RECALL.md)");
    expect(read).not.toContain("`memory/inbox/`");
    expect(read).not.toContain("general");
    expect(write).toContain("`memory/inbox/`");
    expect(write).toContain("`memory/library/`");
    expect(write).toContain("self-contained and easy to retrieve");
    expect(write).toContain("provenance and uncertainty");
    expect(write).not.toContain("memory/concepts");
    expect(write).not.toContain("Engram will classify");
    expect(write).not.toContain("general");
    expect(recall).toBe(
      "# Recall\n\n## Core\n\n## Conscious\n\n## Subconscious\n\n## Short-term\n",
    );

    const settings = JSON.parse(
      fs.readFileSync(path.join(root, "system", "settings.json"), "utf8"),
    );
    expect(settings.memory_write_skill).toBeNull();
    expect(settings.zones).toEqual([
      { path: "*", policy: "curated" },
      { path: "inbox", policy: "curated" },
      { path: "library", policy: "sharded" },
    ]);
    const parsedSettings = readSettingsForSleep(root);
    expect(parsedSettings.zones).toEqual(settings.zones);
    expect(zonePolicyForPath(parsedSettings, "new-taxonomy/first-note.md")).toBe("curated");
    expect(zonePolicyForPath(parsedSettings, "library/source.pdf")).toBe("sharded");
  });

  it("backfills the recall contract without overwriting existing curation", async () => {
    const { createMemorySystemCreateTool } = await import("../../runtime/src/knowledge/memory-system-create.js");
    const { backfillMemoryRecallContracts } = await import("../../runtime/src/knowledge/memory-systems.js");
    const tool = createMemorySystemCreateTool();
    const workspace = path.join(stateDir, "ws-recall-backfill");
    const root = path.join(workspace, "memories", "recall-backfill");

    const created = await tool.execute("t", {
      slug: "recall-backfill",
      workspace_path: workspace,
      ...CREATE_BODY,
    }) as any;
    expect(created.status).toBe("ok");
    fs.rmSync(path.join(root, "RECALL.md"));
    fs.writeFileSync(path.join(root, "READ.md"), "# Legacy guide\n");

    const first = backfillMemoryRecallContracts();

    expect(first.updated).toContainEqual({
      slug: "recall-backfill",
      files: ["RECALL.md", "READ.md"],
    });
    expect(fs.readFileSync(path.join(root, "READ.md"), "utf8")).toContain("[RECALL.md](RECALL.md)");
    const curated = "# Recall\n\n## Core\n\n- [Identity](memory/identity.md)\n";
    fs.writeFileSync(path.join(root, "RECALL.md"), curated);

    const second = backfillMemoryRecallContracts();

    expect(second.updated.find((entry) => entry.slug === "recall-backfill")).toBeUndefined();
    expect(fs.readFileSync(path.join(root, "RECALL.md"), "utf8")).toBe(curated);
  });

  it("refreshes a healthy registered space without repairing or reshaping its files", async () => {
    const { createMemorySystemCreateTool } = await import("../../runtime/src/knowledge/memory-system-create.js");
    const tool = createMemorySystemCreateTool();
    const workspace = path.join(stateDir, "ws-refresh-bytes");
    const root = path.join(workspace, "memories", "refresh-bytes");

    const first = await tool.execute("t", {
      slug: "refresh-bytes",
      workspace_path: workspace,
      ...CREATE_BODY,
    }) as any;
    expect(first.status).toBe("ok");

    fs.rmSync(path.join(root, "memory", "library"), { recursive: true, force: true });
    fs.writeFileSync(path.join(root, "WRITE.md"), "operator-owned contract\n");
    const second = await tool.execute("t", {
      slug: "refresh-bytes",
      workspace_path: workspace,
      ...CREATE_BODY,
    }) as any;

    expect(second.status).toBe("ok");
    expect(second.refreshed_existing).toBe(true);
    expect(fs.existsSync(path.join(root, "memory", "library"))).toBe(false);
    expect(fs.readFileSync(path.join(root, "WRITE.md"), "utf8")).toBe(
      "operator-owned contract\n",
    );
  });

  it("keeps the complete SUMMARY.md text for agent-search consumers", async () => {
    const { createMemorySystemCreateTool } = await import("../../runtime/src/knowledge/memory-system-create.js");
    const { getMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const tool = createMemorySystemCreateTool();
    const workspace = path.join(stateDir, "ws-full-summary");
    const fullSummary = `This Space remembers ${"detailed project context ".repeat(12)}without clipping.`;

    const created = await tool.execute("t", {
      slug: "full-summary",
      workspace_path: workspace,
      ...CREATE_BODY,
      summary: fullSummary,
    }) as any;
    expect(created.status).toBe("ok");
    expect(getMemorySystem("full-summary")?.summary).toBe(fullSummary);
    expect(fs.readFileSync(
      path.join(workspace, "memories", "full-summary", "SUMMARY.md"),
      "utf8",
    )).toBe(`${fullSummary}\n`);
    expect(fs.readFileSync(
      path.join(workspace, "memories", "full-summary", "READ.md"),
      "utf8",
    )).toContain(fullSummary);
  });

  it("pins a registered partial space before repairing its missing contracts", async () => {
    const { createMemorySystemCreateTool } = await import("../../runtime/src/knowledge/memory-system-create.js");
    const { getMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const tool = createMemorySystemCreateTool();
    const originalWorkspace = path.join(stateDir, "ws-partial-original");
    const otherWorkspace = path.join(stateDir, "ws-partial-other");
    const originalRoot = path.join(originalWorkspace, "memories", "partial-space");

    expect((await tool.execute("t", {
      slug: "partial-space",
      workspace_path: originalWorkspace,
      ...CREATE_BODY,
    }) as any).status).toBe("ok");
    fs.rmSync(path.join(originalRoot, "WRITE.md"));

    const refusedMove = await tool.execute("t", {
      slug: "partial-space",
      workspace_path: otherWorkspace,
      ...CREATE_BODY,
    }) as any;
    expect(refusedMove).toMatchObject({ status: "error", error: "exists_elsewhere" });
    expect(getMemorySystem("partial-space")?.system_root).toBe(originalRoot);
    expect(fs.existsSync(path.join(otherWorkspace, "memories", "partial-space"))).toBe(false);

    const repaired = await tool.execute("t", {
      slug: "partial-space",
      workspace_path: originalWorkspace,
      ...CREATE_BODY,
    }) as any;
    expect(repaired.status).toBe("ok");
    expect(getMemorySystem("partial-space")?.system_root).toBe(originalRoot);
    expect(fs.readFileSync(path.join(originalRoot, "WRITE.md"), "utf8")).toMatch(
      /^new engram space, not slept yet\n/,
    );
    expect(repaired).toMatchObject({
      created: false,
      refreshed_existing: true,
      repaired_files: ["WRITE.md"],
    });
  });

  it("repairs a missing READ honestly and marks the next admitted pass for cleanup", async () => {
    const { createMemorySystemCreateTool } = await import("../../runtime/src/knowledge/memory-system-create.js");
    const tool = createMemorySystemCreateTool();
    const workspace = path.join(stateDir, "ws-read-repair");
    const root = path.join(workspace, "memories", "read-repair");

    expect((await tool.execute("t", {
      slug: "read-repair",
      workspace_path: workspace,
      ...CREATE_BODY,
    }) as any).status).toBe("ok");
    fs.rmSync(path.join(root, "READ.md"));
    fs.writeFileSync(path.join(root, "WRITE.md"), "# Established filing rules\n\nKeep this rule.\n");

    const repaired = await tool.execute("t", {
      slug: "read-repair",
      workspace_path: workspace,
      ...CREATE_BODY,
    }) as any;
    const read = fs.readFileSync(path.join(root, "READ.md"), "utf8");
    const write = fs.readFileSync(path.join(root, "WRITE.md"), "utf8");
    expect(repaired).toMatchObject({ status: "ok", created: false, refreshed_existing: true });
    expect(repaired.repaired_files).toEqual(expect.arrayContaining([
      "WRITE.md (cleanup marker)",
      "READ.md",
    ]));
    expect(read).toContain("was restored because `READ.md` was missing");
    expect(read).toContain("Purpose line.");
    expect(read).toContain("Remember durable information here when it fits this description");
    expect(read).toContain("Recall this Space when that knowledge may help");
    expect(read).not.toContain("`memory/inbox/`");
    expect(read).not.toContain("sleep has not run yet");
    expect(write).toMatch(/^new engram space, not slept yet\n/);
    expect(write).toContain("Keep this rule.");
  });

  it("repairs missing settings without demoting an existing agent primary", async () => {
    const { createMemorySystemCreateTool } = await import("../../runtime/src/knowledge/memory-system-create.js");
    const {
      getMemorySystem,
      registerMemorySystem,
      writeSettings,
    } = await import("../../runtime/src/knowledge/memory-systems.js");
    const tool = createMemorySystemCreateTool();
    const workspace = path.join(stateDir, "ws-settings-primary");
    const root = path.join(workspace, "memories", "settings-primary");

    expect((await tool.execute("t", {
      slug: "settings-primary",
      workspace_path: workspace,
      ...CREATE_BODY,
    }) as any).status).toBe("ok");
    writeSettings(root, {
      sleep: { threshold_files: 17, threshold_minutes: 90, enabled: true },
      memory_write_skill: null,
      zones: null,
      space_kind: "agent",
      owner_agent_id: "worker",
    });
    registerMemorySystem({
      slug: "settings-primary",
      workspace_path: workspace,
      system_root: root,
    });
    fs.rmSync(path.join(root, "system", "settings.json"));

    const repaired = await tool.execute("t", {
      slug: "settings-primary",
      title: "Settings primary",
      audience: "internal",
      readme: "# Settings primary\n\nAgent-owned repair test.",
      workspace_path: workspace,
      owner_agent: "worker",
    }) as any;

    expect(repaired).toMatchObject({
      status: "ok",
      created: false,
      refreshed_existing: true,
      repaired_files: ["system/settings.json"],
    });
    expect(getMemorySystem("settings-primary")).toMatchObject({
      space_kind: "agent",
      owner_agent_id: "worker",
      threshold_files: 17,
      threshold_minutes: 90,
    });
    expect(JSON.parse(
      fs.readFileSync(path.join(root, "system", "settings.json"), "utf8"),
    )).toMatchObject({
      space_kind: "agent",
      owner_agent_id: "worker",
      zones: [
        { path: "*", policy: "curated" },
        { path: "inbox", policy: "curated" },
        { path: "library", policy: "sharded" },
      ],
    });
  });

  it("re-create preserves an existing Fold binding and never re-derives the home", async () => {
    const { createMemorySystemCreateTool } = await import("../../runtime/src/knowledge/memory-system-create.js");
    const { getMemorySystem, registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const tool = createMemorySystemCreateTool();

    const wsA = path.join(stateDir, "ws-a");
    const first = await tool.execute("t", { slug: "kb-one", workspace_path: wsA, ...CREATE_BODY }) as any;
    expect(first.status).toBe("ok");
    const rootA = path.join(wsA, "memories", "kb-one");
    expect(getMemorySystem("kb-one")?.system_root).toBe(rootA);

    // Simulate a live binding (what attach writes).
    registerMemorySystem({
      slug: "kb-one",
      workspace_path: wsA,
      system_root: rootA,
      fold_project: "kb-one",
      fold_project_id: "11111111-aaaa-bbbb-cccc-222222222222",
    });

    // Attach now runs on EVERY create (attach-for-all): the re-create
    // verifies the binding against Fold, so a healthy project at the
    // expected indexed root must be preserved as-is.
    foldMock.getProject.mockResolvedValue({
      id: "11111111-aaaa-bbbb-cccc-222222222222",
      slug: "kb-one",
      root_path: path.join(rootA, "memory"),
    });

    // Re-create with the SAME explicit home: binding must survive (fix 1).
    const again = await tool.execute("t", { slug: "kb-one", workspace_path: wsA, ...CREATE_BODY }) as any;
    expect(again.status).toBe("ok");
    const row = getMemorySystem("kb-one")!;
    expect(row.fold_project).toBe("kb-one");
    expect(row.fold_project_id).toBe("11111111-aaaa-bbbb-cccc-222222222222");
    expect(row.system_root).toBe(rootA);

    // Re-create with NO placement hints (would re-derive to the shared home
    // pre-fix): the registered home must win (fix 2). No explicit ws and no
    // owner agent → old code would call ensureMemorySystemsWorkspace; the
    // existing-row branch must short-circuit placement before that matters.
    const third = await tool.execute("t", { slug: "kb-one", ...CREATE_BODY }) as any;
    expect(third.status).toBe("ok");
    expect(getMemorySystem("kb-one")?.system_root).toBe(rootA);
    expect(getMemorySystem("kb-one")?.fold_project_id).toBe("11111111-aaaa-bbbb-cccc-222222222222");
  });

  it("preserves a grandfathered legacy layout flag during refresh", async () => {
    const { createMemorySystemCreateTool } = await import("../../runtime/src/knowledge/memory-system-create.js");
    const { getMemorySystem, registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const tool = createMemorySystemCreateTool();
    const workspace = path.join(stateDir, "ws-legacy-refresh");
    const root = path.join(workspace, "memories", "legacy-refresh");

    expect((await tool.execute("t", {
      slug: "legacy-refresh",
      workspace_path: workspace,
      ...CREATE_BODY,
    }) as any).status).toBe("ok");
    registerMemorySystem({
      slug: "legacy-refresh",
      workspace_path: workspace,
      system_root: root,
      is_legacy_engram: true,
    });

    const refreshed = await tool.execute("t", {
      slug: "legacy-refresh",
      workspace_path: workspace,
      ...CREATE_BODY,
    }) as any;
    expect(refreshed.status).toBe("ok");
    expect(getMemorySystem("legacy-refresh")?.is_legacy_engram).toBe(true);
  });

  it("repairs a partial wrapped legacy Space without creating a modern memory tree", async () => {
    const { createMemorySystemCreateTool } = await import("../../runtime/src/knowledge/memory-system-create.js");
    const { getMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const tool = createMemorySystemCreateTool();
    const workspace = path.join(stateDir, "ws-legacy-partial");
    const root = path.join(workspace, "memories", "legacy-partial");

    expect((await tool.execute("t", {
      slug: "legacy-partial",
      workspace_path: workspace,
      ...CREATE_BODY,
    }) as any).status).toBe("ok");
    fs.rmSync(path.join(root, "memory"), { recursive: true, force: true });
    fs.mkdirSync(path.join(root, "engram", "inbox"), { recursive: true });
    fs.writeFileSync(path.join(root, "engram", "inbox", "kept.md"), "legacy note\n");
    fs.rmSync(path.join(root, "READ.md"));
    fs.rmSync(path.join(root, "WRITE.md"));
    fs.rmSync(path.join(root, "system", "settings.json"));
    getDb().prepare("UPDATE memory_systems SET is_legacy_engram = 1 WHERE slug = ?")
      .run("legacy-partial");

    const repaired = await tool.execute("t", {
      slug: "legacy-partial",
      workspace_path: workspace,
      ...CREATE_BODY,
    }) as any;

    expect(repaired).toMatchObject({ status: "ok", created: false, refreshed_existing: true });
    expect(getMemorySystem("legacy-partial")?.is_legacy_engram).toBe(true);
    expect(fs.existsSync(path.join(root, "memory"))).toBe(false);
    expect(fs.readFileSync(path.join(root, "engram", "inbox", "kept.md"), "utf8")).toBe("legacy note\n");
    expect(JSON.parse(
      fs.readFileSync(path.join(root, "system", "settings.json"), "utf8"),
    ).zones).toBeNull();
    const repairedWrite = fs.readFileSync(path.join(root, "WRITE.md"), "utf8");
    expect(repairedWrite).toMatch(/^new engram space, not slept yet\n/);
    expect(repairedWrite).toContain("`engram/inbox/`");
    expect(repairedWrite).not.toContain("`memory/inbox/`");
    expect(repairedWrite).toContain("no established library route");
  });

  it("restores a missing access contract from the registered ACL snapshot", async () => {
    const { createMemorySystemCreateTool } = await import("../../runtime/src/knowledge/memory-system-create.js");
    const tool = createMemorySystemCreateTool();
    const workspace = path.join(stateDir, "ws-access-repair");
    const root = path.join(workspace, "memories", "access-repair");
    const retainedAccess = {
      audience: "internal",
      owners: ["legacy-owner"],
      agents: {
        "*": { r: false, w: false, s: false },
        "legacy-owner": { r: true, w: true, s: true },
      },
    };

    expect((await tool.execute("t", {
      slug: "access-repair",
      workspace_path: workspace,
      ...CREATE_BODY,
    }) as any).status).toBe("ok");
    getDb().prepare(`UPDATE memory_systems
      SET access_json = ?, is_legacy_engram = 1
      WHERE slug = ?`)
      .run(JSON.stringify(retainedAccess), "access-repair");
    fs.rmSync(path.join(root, "system", "access.json"));

    const repaired = await tool.execute("t", {
      slug: "access-repair",
      workspace_path: workspace,
      ...CREATE_BODY,
      access: {
        audience: "internal",
        owners: [],
        agents: { "*": { r: false, w: false, s: false } },
      },
    }) as any;

    expect(repaired).toMatchObject({ status: "ok", created: false, refreshed_existing: true });
    expect(JSON.parse(
      fs.readFileSync(path.join(root, "system", "access.json"), "utf8"),
    )).toEqual(retainedAccess);
    expect(getDb().prepare("SELECT access_json FROM memory_systems WHERE slug = ?")
      .get("access-repair")).toMatchObject({ access_json: JSON.stringify(retainedAccess) });
  });

  it("re-create with Fold unreachable leaves an existing binding untouched", async () => {
    const { createMemorySystemCreateTool } = await import("../../runtime/src/knowledge/memory-system-create.js");
    const { getMemorySystem, registerMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const tool = createMemorySystemCreateTool();

    const wsN = path.join(stateDir, "ws-net");
    const first = await tool.execute("t", { slug: "kb-net", workspace_path: wsN, ...CREATE_BODY }) as any;
    expect(first.status).toBe("ok");
    const rootN = path.join(wsN, "memories", "kb-net");
    registerMemorySystem({
      slug: "kb-net",
      workspace_path: wsN,
      system_root: rootN,
      fold_project: "kb-net",
      fold_project_id: "22222222-aaaa-bbbb-cccc-333333333333",
    });

    // Transient failure (Fold down) is NOT "project gone": the binding must
    // survive the attach-for-all verify instead of being wiped and stranded.
    foldMock.getProject.mockRejectedValue(new Error("fetch failed (ECONNREFUSED)"));
    const again = await tool.execute("t", { slug: "kb-net", workspace_path: wsN, ...CREATE_BODY }) as any;
    expect(again.status).toBe("ok");
    expect(getMemorySystem("kb-net")?.fold_project).toBe("kb-net");
    expect(getMemorySystem("kb-net")?.fold_project_id).toBe("22222222-aaaa-bbbb-cccc-333333333333");
    expect(String(again.message)).toContain("Fold indexing could not be verified");
  });

  it("refuses a re-create that points at a different explicit home (a move)", async () => {
    const { createMemorySystemCreateTool } = await import("../../runtime/src/knowledge/memory-system-create.js");
    const tool = createMemorySystemCreateTool();

    const wsA = path.join(stateDir, "ws-move-a");
    const wsB = path.join(stateDir, "ws-move-b");
    const first = await tool.execute("t", { slug: "kb-move", workspace_path: wsA, ...CREATE_BODY }) as any;
    expect(first.status).toBe("ok");

    const moved = await tool.execute("t", { slug: "kb-move", workspace_path: wsB, ...CREATE_BODY }) as any;
    expect(moved.status).toBe("error");
    expect(moved.error).toBe("exists_elsewhere");
  });
});

// ---------------------------------------------------------------------------
// Cross-project creation note
// ---------------------------------------------------------------------------

// The 2026-08-16 shakedown finding: a Space created with an explicit
// project_id from a chat sitting in another Project succeeded silently, and the
// caller only learned at recall time that context_search (which follows the
// chat's Project) could not see it. The tool answered with a note saying the
// two now disagreed.
//
// `project_id` is gone (#629): a project-scoped Space is connected to the
// calling chat's own Project and nothing in the arguments can send it
// elsewhere, so the disagreement the note described is no longer reachable
// through this tool. The note itself is kept in the handler as a backstop --
// the write has already happened by the time it runs -- but the way to trigger
// it has been removed, and that is what these assertions now pin.
describe("memory_system_create Project scope", () => {
  it("connects a project-scoped Space to the chat's own Project and says nothing about a mismatch", async () => {
    const { createMemorySystemCreateTool } = await import("../../runtime/src/knowledge/memory-system-create.js");
    const here = createProject({ name: "Chat Here" }).id;
    const elsewhere = createProject({ name: "Elsewhere" }).id;
    const sessionKey = "agent:main:aa:create-note-repro";
    setSessionProjectId(sessionKey, here);
    const tool = createMemorySystemCreateTool(undefined, sessionKey);
    const wsN = path.join(stateDir, "ws-note");

    // A stray `project_id` is not refused -- these schemas allow unknown
    // properties -- but it must not move the Space.
    const crossed = await tool.execute("t", {
      slug: "kb-elsewhere",
      workspace_path: wsN,
      ...CREATE_BODY,
      project_id: elsewhere,
    }) as any;
    expect(crossed.status).toBe("ok");
    expect(crossed.connection).toMatchObject({ scope: "project", projectIds: [here] });
    expect(crossed.connection.projectIds).not.toContain(elsewhere);
    expect(crossed.outside_current_chat_project).toBeUndefined();
    expect(String(crossed.message)).not.toContain("this chat is in project");

    const local = await tool.execute("t", {
      slug: "kb-local",
      workspace_path: wsN,
      ...CREATE_BODY,
    }) as any;
    expect(local.status).toBe("ok");
    expect(local.connection).toMatchObject({ scope: "project", projectIds: [here] });
    expect(local.outside_current_chat_project).toBeUndefined();
    expect(String(local.message)).not.toContain("this chat is in project");
  });
});

// ---------------------------------------------------------------------------
// Fix 4 — scan sweep slug-collision guard
// ---------------------------------------------------------------------------

describe("scanForMemorySystems duplicate guard", () => {
  it.each([
    { label: "Fold wrapper", wrapped: true },
    { label: "engram root", wrapped: false },
  ])(
    "rediscovers a contract-bearing $label after retiring its v1 scaffold",
    async ({ wrapped }) => {
      const { deleteMemorySystem, getMemorySystem, scanForMemorySystems } =
        await import("../../runtime/src/knowledge/memory-systems.js");
      const workspace = path.join(stateDir, wrapped ? "retired-wrapper" : "retired-root");
      const systemRoot = wrapped ? path.join(workspace, "fold") : path.join(workspace, "engram");
      const legacyRoot = wrapped ? path.join(systemRoot, "engram") : systemRoot;
      const slug = `${path.basename(workspace)}-engram`;

      seedContractFiles(systemRoot);
      fs.mkdirSync(path.join(legacyRoot, "inbox"), { recursive: true });
      fs.mkdirSync(path.join(legacyRoot, "concepts"), { recursive: true });
      fs.writeFileSync(path.join(legacyRoot, "memory.md"), "# Legacy memory index\n");

      expect(scanForMemorySystems([workspace]).registered).toContain(slug);
      expect(getMemorySystem(slug)?.system_root).toBe(systemRoot);

      deleteMemorySystem(slug);
      fs.rmSync(path.join(legacyRoot, "memory.md"));
      fs.rmSync(path.join(legacyRoot, "inbox"), { recursive: true });
      fs.rmSync(path.join(legacyRoot, "concepts"), { recursive: true });
      if (wrapped) fs.rmSync(legacyRoot, { recursive: true });

      const report = scanForMemorySystems([workspace]);
      expect(report.registered).toContain(slug);
      expect(report.skipped_v1_engrams).toEqual([]);
      expect(getMemorySystem(slug)).toMatchObject({
        system_root: systemRoot,
        is_legacy_engram: true,
      });
    },
  );

  it("skips a duplicate copy whose slug is live elsewhere; self-heals a dead root", async () => {
    const { registerMemorySystem, getMemorySystem, scanForMemorySystems } = await import("../../runtime/src/knowledge/memory-systems.js");

    // Live system registered at ws-live.
    const wsLive = path.join(stateDir, "ws-live");
    const liveRoot = path.join(wsLive, "memories", "kb-dup");
    seedContractFiles(liveRoot);
    registerMemorySystem({ slug: "kb-dup", workspace_path: wsLive, system_root: liveRoot });

    // Orphaned duplicate copy under another workspace's memories/.
    const wsOrphan = path.join(stateDir, "ws-orphan");
    const orphanRoot = path.join(wsOrphan, "memories", "kb-dup");
    seedContractFiles(orphanRoot);

    const report = scanForMemorySystems([wsOrphan]);
    expect(report.skipped_duplicates).toEqual([
      { slug: "kb-dup", path: orphanRoot, registered_root: liveRoot },
    ]);
    expect(getMemorySystem("kb-dup")?.system_root).toBe(liveRoot);

    // Dead registered root (files removed) → the scan may re-home the slug.
    fs.rmSync(liveRoot, { recursive: true, force: true });
    const heal = scanForMemorySystems([wsOrphan]);
    expect(heal.registered).toContain("kb-dup");
    expect(getMemorySystem("kb-dup")?.system_root).toBe(orphanRoot);
  });
});

// ---------------------------------------------------------------------------
// Fix 3 — attachFoldToMemorySystem verifies + heals
// ---------------------------------------------------------------------------

describe("attachFoldToMemorySystem verify-and-heal", () => {
  it("repairs a half-binding (id only) when the project root is healthy", async () => {
    const { registerMemorySystem, getMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { attachFoldToMemorySystem } = await import("../../runtime/src/knowledge/fold-manager.js");

    const ws = path.join(stateDir, "ws-half");
    const root = path.join(ws, "memories", "kb-half");
    seedContractFiles(root);
    registerMemorySystem({
      slug: "kb-half",
      workspace_path: ws,
      system_root: root,
      fold_project_id: "half-id-0001",
    });
    expect(getMemorySystem("kb-half")?.fold_project).toBeNull();

    foldMock.getProject.mockResolvedValue({
      id: "half-id-0001",
      slug: "kb-half",
      root_path: path.join(root, "memory"),
    });

    const project = await attachFoldToMemorySystem("kb-half");
    expect(project?.id).toBe("half-id-0001");
    expect(foldMock.relocateProject).not.toHaveBeenCalled();
    expect(foldMock.createProject).not.toHaveBeenCalled();
    // Row repaired: slug half restored.
    expect(getMemorySystem("kb-half")?.fold_project).toBe("kb-half");
  });

  it("relocates the project when its root is stale (system moved), for the index the instance made", async () => {
    const { registerMemorySystem, getMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { attachFoldToMemorySystem } = await import("../../runtime/src/knowledge/fold-manager.js");
    const { recordMemorySpaceIndexMade } = await import("../../runtime/src/memory-space-registry/index-made.js");

    const ws = path.join(stateDir, "ws-stale");
    const root = path.join(ws, "memories", "kb-stale");
    seedContractFiles(root);
    const registered = registerMemorySystem({
      slug: "kb-stale",
      workspace_path: ws,
      system_root: root,
      fold_project: "kb-stale",
      fold_project_id: "stale-id-0001",
    });
    // As its attach recorded when it made the project.
    recordMemorySpaceIndexMade(registered.memory_id, "stale-id-0001");

    const abandoned = path.join(stateDir, "abandoned", "kb-stale", "memory");
    foldMock.getProject.mockResolvedValue({ id: "stale-id-0001", slug: "kb-stale", root_path: abandoned });
    foldMock.relocateProject.mockImplementation(async (_id: string, p: { new_root_path: string }) => ({
      project: { id: "stale-id-0001", slug: "kb-stale", root_path: p.new_root_path },
      job_id: "job-1",
    }));

    const project = await attachFoldToMemorySystem("kb-stale");
    expect(foldMock.relocateProject).toHaveBeenCalledWith("stale-id-0001", {
      new_root_path: path.join(root, "memory"),
      reindex: true,
    });
    expect(project?.root_path).toBe(path.join(root, "memory"));
    const row = getMemorySystem("kb-stale")!;
    expect(row.fold_project).toBe("kb-stale");
    expect(row.fold_project_id).toBe("stale-id-0001");
  });

  it("never re-points a project the instance did not make for the Space: it leaves it and attaches a fresh one", async () => {
    const { registerMemorySystem, getMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { attachFoldToMemorySystem } = await import("../../runtime/src/knowledge/fold-manager.js");

    const ws = path.join(stateDir, "ws-stale-adopted");
    const root = path.join(ws, "memories", "kb-stale-adopted");
    seedContractFiles(root);
    // Bound to someone else's project, under the slug the instance would give one it made.
    registerMemorySystem({
      slug: "kb-stale-adopted",
      workspace_path: ws,
      system_root: root,
      fold_project: "kb-stale-adopted",
      fold_project_id: "theirs-0001",
    });
    foldMock.getProject.mockResolvedValue({
      id: "theirs-0001",
      slug: "kb-stale-adopted",
      root_path: path.join(stateDir, "someone-else", "corpus"),
    });
    foldMock.createProject.mockImplementation(async (p: { slug: string; root_path: string }) => ({
      id: "fresh-0001",
      slug: p.slug,
      root_path: p.root_path,
    }));

    const project = await attachFoldToMemorySystem("kb-stale-adopted");
    expect(foldMock.relocateProject).not.toHaveBeenCalled();
    expect(project?.id).toBe("fresh-0001");
    expect(getMemorySystem("kb-stale-adopted")?.fold_project_id).toBe("fresh-0001");
  });

  it("clears a dead binding (project deleted) and attaches a fresh project", async () => {
    const { registerMemorySystem, getMemorySystem } = await import("../../runtime/src/knowledge/memory-systems.js");
    const { attachFoldToMemorySystem } = await import("../../runtime/src/knowledge/fold-manager.js");

    const ws = path.join(stateDir, "ws-dead");
    const root = path.join(ws, "memories", "kb-dead");
    seedContractFiles(root);
    registerMemorySystem({
      slug: "kb-dead",
      workspace_path: ws,
      system_root: root,
      fold_project: "kb-dead",
      fold_project_id: "dead-id-0001",
    });

    foldMock.getProject.mockRejectedValue(new Error("project not found (404)"));
    foldMock.createProject.mockImplementation(async (p: { slug: string; root_path: string }) => ({
      id: "fresh-id-0002",
      slug: p.slug,
      root_path: p.root_path,
    }));

    const project = await attachFoldToMemorySystem("kb-dead");
    expect(foldMock.createProject).toHaveBeenCalled();
    expect(project?.id).toBe("fresh-id-0002");
    const row = getMemorySystem("kb-dead")!;
    expect(row.fold_project_id).toBe("fresh-id-0002");
    expect(row.fold_project).toBe("kb-dead");
  });
});
