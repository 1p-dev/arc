import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closeOrchestrationDb as closeDb } from "../../runtime/src/player-one-db/orchestration-store.js";

/**
 * The two names prompt captures used to occupy at a workspace ROOT. They are
 * LITERALS here on purpose: since 2026-09-14 nothing writes them (captures live
 * under the agent's state directory, and `runPromptCaptureCleanup` deletes
 * what the old location left behind), so there is no module left to import them
 * from -- and the Fold excludes must keep naming them for as long as a tenant
 * can roll into this release with the files still on disk. A pin on literals is
 * what keeps `fold-workspace-excludes.ts` spelling them the same way.
 */
const LEGACY_CAPTURES_DIRNAME = "captures";
const LEGACY_CAPTURE_FILENAME = ".prompt-capture.json";

/**
 * Prompt captures must never be indexed as memories (#730).
 *
 * Eight legacy attachments on one production tenant index a workspace ROOT
 * with an include-everything pattern and an empty exclude list, and four of
 * those roots hold a `captures/` directory. Each capture is a 150-200 KB JSON of system prompt
 * and tool schemas that Fold's chunker cannot split, so it falls back to a
 * dozen byte cuts and summarises every one of them through the gateway -- the
 * same model capacity users are queuing for. In one workspace 183 of 292
 * indexed files were captures.
 *
 * Two halves are covered here:
 *   - new root attachments carry the capture excludes from birth, and a
 *     `fold/` subdir attachment does not (captures sit at the root; a pattern
 *     there would be a lie about what that project indexes);
 *   - existing attachments are migrated ONCE, by CHANGING the project's
 *     exclude list. Fold queues its own reindex off a pattern change, which is
 *     a source change and exactly what the 2026-09-03 ruling on #681 allows.
 *     The sweep itself reads no status, no stats and no health, and queues no
 *     indexing: a reading must never buy indexing work.
 */

let stateDir: string;
let mainWorkspace: string;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "fix730-fold-"));
  mainWorkspace = path.join(stateDir, "workspaces", "main");
  fs.mkdirSync(mainWorkspace, { recursive: true });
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
  closeDb();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

const foldMock = {
  getProject: vi.fn(),
  updateProject: vi.fn(),
  createProject: vi.fn(),
  relocateProject: vi.fn(),
  getProjectStats: vi.fn(),
  getProjectStatus: vi.fn(),
  getProjectHealth: vi.fn(),
  reindexProject: vi.fn(),
  listProjects: vi.fn(),
  deleteProject: vi.fn(),
  health: vi.fn(),
};

vi.mock("../../runtime/src/knowledge/fold-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/knowledge/fold-client.js")>()),
  isFoldConfigured: () => true,
  getFoldClient: () => foldMock,
  getFoldBaseUrl: () => "http://fold.test.invalid:3030",
}));

function project(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    slug: id,
    name: id,
    provider: "local",
    root_path: `/data/workspaces/${id}`,
    memory_count: 10,
    include: ["**/*"],
    exclude: [],
    created_at: "2026-08-01T00:00:00Z",
    updated_at: "2026-09-01T00:00:00Z",
    ...overrides,
  };
}

async function seedWorkspace(id: string, foldProjectId: string | null, foldSubdir?: string): Promise<void> {
  const { getOrchestrationDb: getDb, sqlParams } = await import("../../runtime/src/player-one-db/orchestration-store.js");
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 0, ?, ?)",
  ).run(...sqlParams(id, id, id, "", path.join(stateDir, "workspaces", id), now, now));
  db.prepare("UPDATE workspaces SET foldProjectId = ?, foldSubdir = ? WHERE id = ?").run(
    ...sqlParams(foldProjectId, foldSubdir ?? null, id),
  );
}

async function wipeWorkspaces(): Promise<void> {
  const { getOrchestrationDb: getDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");
  getDb().prepare("DELETE FROM workspaces").run();
}

async function clearMarker(): Promise<void> {
  const { captureExcludeMarkerPath } = await import("../../runtime/src/knowledge/fold-workspace-excludes.js");
  fs.rmSync(captureExcludeMarkerPath(mainWorkspace), { force: true });
}

beforeEach(async () => {
  for (const fn of Object.values(foldMock)) fn.mockReset();
  await wipeWorkspaces();
  await clearMarker();
});

describe("workspace-root exclude defaults", () => {
  it("names the capture paths the writer actually uses", async () => {
    // The patterns are spelled out in a leaf module so the Fold layer does not
    // import the agent config graph, and this is the pin that keeps them
    // spelled the way the files on existing tenants are actually named.
    const { FOLD_WORKSPACE_ROOT_EXCLUDES } = await import("../../runtime/src/knowledge/fold-workspace-excludes.js");
    expect(FOLD_WORKSPACE_ROOT_EXCLUDES).toContain(`${LEGACY_CAPTURES_DIRNAME}/**`);
    expect(FOLD_WORKSPACE_ROOT_EXCLUDES).toContain(LEGACY_CAPTURE_FILENAME);
  });

  it("merges with whatever the caller asked for, without duplicating", async () => {
    const { FOLD_WORKSPACE_ROOT_EXCLUDES, mergeWorkspaceRootExcludes } =
      await import("../../runtime/src/knowledge/fold-workspace-excludes.js");
    const merged = mergeWorkspaceRootExcludes(["*.log", LEGACY_CAPTURE_FILENAME]);
    expect(merged).toContain("*.log");
    for (const pattern of FOLD_WORKSPACE_ROOT_EXCLUDES) {
      expect(merged.filter((p) => p === pattern)).toHaveLength(1);
    }
    expect(mergeWorkspaceRootExcludes(undefined)).toEqual([...FOLD_WORKSPACE_ROOT_EXCLUDES]);
  });

  it("reads a partial or absent list as one that still needs the defaults", async () => {
    const { FOLD_WORKSPACE_ROOT_EXCLUDES, workspaceRootExcludesMissing } =
      await import("../../runtime/src/knowledge/fold-workspace-excludes.js");
    // Fold's ProjectResponse does not echo the patterns back on every server,
    // so "undefined" is the shape a live attachment shows up as. Treating it
    // as "already done" would silently skip every project that needs it.
    expect(workspaceRootExcludesMissing(undefined)).toBe(true);
    expect(workspaceRootExcludesMissing([])).toBe(true);
    expect(workspaceRootExcludesMissing([`${LEGACY_CAPTURES_DIRNAME}/**`])).toBe(true);
    expect(workspaceRootExcludesMissing([...FOLD_WORKSPACE_ROOT_EXCLUDES])).toBe(false);
    expect(workspaceRootExcludesMissing([...FOLD_WORKSPACE_ROOT_EXCLUDES, "*.log"])).toBe(false);
  });
});

describe("foldAttach", () => {
  it("excludes captures when it attaches a workspace ROOT", async () => {
    const { FOLD_WORKSPACE_ROOT_EXCLUDES } = await import("../../runtime/src/knowledge/fold-workspace-excludes.js");
    const { foldAttach } = await import("../../runtime/src/knowledge/fold-manager.js");
    await seedWorkspace("alpha", null);
    foldMock.createProject.mockResolvedValue(project("alpha"));

    await foldAttach({ workspaceId: "alpha" });

    const sent = foldMock.createProject.mock.calls[0][0] as { exclude?: string[] };
    for (const pattern of FOLD_WORKSPACE_ROOT_EXCLUDES) {
      expect(sent.exclude).toContain(pattern);
    }
  });

  it("keeps the caller's own excludes alongside the defaults", async () => {
    const { foldAttach } = await import("../../runtime/src/knowledge/fold-manager.js");
    await seedWorkspace("beta", null);
    foldMock.createProject.mockResolvedValue(project("beta"));

    await foldAttach({ workspaceId: "beta", exclude: ["*.log"] });

    const sent = foldMock.createProject.mock.calls[0][0] as { exclude?: string[] };
    expect(sent.exclude).toContain("*.log");
    expect(sent.exclude).toContain(`${LEGACY_CAPTURES_DIRNAME}/**`);
  });

  it("does not claim a `fold/` attachment excludes anything at the root", async () => {
    const { foldAttach } = await import("../../runtime/src/knowledge/fold-manager.js");
    await seedWorkspace("gamma", null);
    foldMock.createProject.mockResolvedValue(project("gamma"));

    await foldAttach({ workspaceId: "gamma", subdir: "fold" });

    const sent = foldMock.createProject.mock.calls[0][0] as { exclude?: string[] };
    expect(sent.exclude ?? []).not.toContain(`${LEGACY_CAPTURES_DIRNAME}/**`);
  });
});

describe("foldAttach on a jailed agent's own workspace", () => {
  /**
   * A jailed agent's chats each read only their own files (A4 review, note 4):
   * an index of its workspace root would hand every chat's files to whoever
   * searches it. Jail status is the real one, read off a registration on disk.
   */
  async function registerAgents(agents: Array<Record<string, unknown>>): Promise<void> {
    fs.writeFileSync(path.join(stateDir, "1p.json"), JSON.stringify({ agents: { list: agents } }));
    const { invalidateAgentLocalResourcePrincipalCache } =
      await import("../../runtime/src/agents/policy/local-resource-principal.js");
    invalidateAgentLocalResourcePrincipalCache();
  }

  async function ownedBy(workspaceId: string, agentId: string): Promise<void> {
    const { getOrchestrationDb: getDb, sqlParams } = await import("../../runtime/src/player-one-db/orchestration-store.js");
    getDb().prepare("UPDATE workspaces SET agentId = ? WHERE id = ?").run(...sqlParams(agentId, workspaceId));
  }

  it("leaves its chats' uploads, received sets and the operator's web uploads out of a root attachment", async () => {
    const { JAILED_WORKSPACE_ROOT_EXCLUDES } = await import("../../runtime/src/knowledge/fold-workspace-excludes.js");
    const { foldAttach } = await import("../../runtime/src/knowledge/fold-manager.js");
    await registerAgents([{ id: "visitors", sandbox: { mode: "all" } }, { id: "helper" }]);
    await seedWorkspace("jailed-root", null);
    await ownedBy("jailed-root", "visitors");
    foldMock.createProject.mockResolvedValue(project("jailed-root"));

    await foldAttach({ workspaceId: "jailed-root", exclude: ["*.log"] });

    const sent = foldMock.createProject.mock.calls[0][0] as { exclude?: string[] };
    expect(JAILED_WORKSPACE_ROOT_EXCLUDES).toEqual(["media/inbound/**", "attachments/**"]);
    for (const pattern of [...JAILED_WORKSPACE_ROOT_EXCLUDES, "inbox/**", "*.log", `${LEGACY_CAPTURES_DIRNAME}/**`]) {
      expect(sent.exclude).toContain(pattern);
    }
  });

  it("leaves an agent that is not jailed indexing its chats' media and uploads, and never the transfer inbox (FB-A6)", async () => {
    const { foldAttach } = await import("../../runtime/src/knowledge/fold-manager.js");
    await registerAgents([{ id: "visitors", sandbox: { mode: "all" } }, { id: "helper" }]);
    await seedWorkspace("open-root", null);
    await ownedBy("open-root", "helper");
    foldMock.createProject.mockResolvedValue(project("open-root"));

    await foldAttach({ workspaceId: "open-root" });

    const sent = foldMock.createProject.mock.calls[0][0] as { exclude?: string[] };
    expect(sent.exclude).not.toContain("media/inbound/**");
    expect(sent.exclude).not.toContain("attachments/**");
    expect(sent.exclude).toContain("inbox/**");
  });
});

describe("runFoldCaptureExcludeSweep", () => {
  it("changes the exclude list of every workspace-root attachment, once", async () => {
    const { FOLD_WORKSPACE_ROOT_EXCLUDES, runFoldCaptureExcludeSweep } =
      await import("../../runtime/src/knowledge/fold-workspace-excludes.js");
    await seedWorkspace("root-a", "proj-a");
    await seedWorkspace("root-b", "proj-b");
    await seedWorkspace("sub-c", "proj-c", "fold");
    await seedWorkspace("loose-d", null);
    foldMock.getProject.mockImplementation(async (id: string) => project(id));
    foldMock.updateProject.mockImplementation(async (id: string) => project(id));

    const first = await runFoldCaptureExcludeSweep({ mainWorkspace });

    expect(first.ran).toBe(true);
    expect(first.updated).toBe(2);
    const patched = foldMock.updateProject.mock.calls.map((call) => call[0] as string).sort();
    expect(patched).toEqual(["proj-a", "proj-b"]);
    for (const call of foldMock.updateProject.mock.calls) {
      const body = call[1] as { exclude?: string[] };
      for (const pattern of FOLD_WORKSPACE_ROOT_EXCLUDES) {
        expect(body.exclude).toContain(pattern);
      }
    }

    // Once per instance: the marker is what stops a roll re-patching (and
    // re-triggering Fold's own reindex) on every boot forever.
    foldMock.updateProject.mockClear();
    const second = await runFoldCaptureExcludeSweep({ mainWorkspace });
    expect(second.ran).toBe(false);
    expect(second.reason).toBe("already_done");
    expect(foldMock.updateProject).not.toHaveBeenCalled();
  });

  it("a marker at version 1 and an attachment without the incoming pattern is patched and written at the current version (finding 27)", async () => {
    const { FOLD_CAPTURE_EXCLUDE_VERSION, captureExcludeMarkerPath, runFoldCaptureExcludeSweep } =
      await import("../../runtime/src/knowledge/fold-workspace-excludes.js");
    const { SHARE_FOLDER, SHARE_INCOMING_FOLDER } = await import("../../runtime/src/sharing/paths.js");
    const incoming = `${SHARE_FOLDER}/*/${SHARE_INCOMING_FOLDER}/**`;
    await seedWorkspace("root-a", "proj-a");
    const markerFile = captureExcludeMarkerPath(mainWorkspace);
    fs.mkdirSync(path.dirname(markerFile), { recursive: true });
    fs.writeFileSync(markerFile, JSON.stringify({ captureExcludeVersion: 1, updatedAt: "2026-09-14T00:00:00Z" }));
    // What the version-1 pass left: the capture patterns, and no share incoming folder.
    foldMock.getProject.mockResolvedValue(
      project("proj-a", { exclude: [`${LEGACY_CAPTURES_DIRNAME}/**`, LEGACY_CAPTURE_FILENAME] }),
    );
    foldMock.updateProject.mockImplementation(async (id: string) => project(id));

    const result = await runFoldCaptureExcludeSweep({ mainWorkspace });

    expect(result.updated).toBe(1);
    const body = foldMock.updateProject.mock.calls[0][1] as { exclude?: string[] };
    expect(body.exclude).toContain(incoming);
    expect(body.exclude).toContain(`${LEGACY_CAPTURES_DIRNAME}/**`);
    const marker = JSON.parse(fs.readFileSync(markerFile, "utf-8")) as { captureExcludeVersion: number };
    expect(marker.captureExcludeVersion).toBe(FOLD_CAPTURE_EXCLUDE_VERSION);
  });

  it("a marker at version 2 and an attachment without the inbox pattern is patched and written at version 3 (FB-A6)", async () => {
    const { FOLD_CAPTURE_EXCLUDE_VERSION, captureExcludeMarkerPath, runFoldCaptureExcludeSweep } =
      await import("../../runtime/src/knowledge/fold-workspace-excludes.js");
    const { SHARE_FOLDER, SHARE_INCOMING_FOLDER } = await import("../../runtime/src/sharing/paths.js");
    const incoming = `${SHARE_FOLDER}/*/${SHARE_INCOMING_FOLDER}/**`;
    await seedWorkspace("root-a", "proj-a");
    const markerFile = captureExcludeMarkerPath(mainWorkspace);
    fs.mkdirSync(path.dirname(markerFile), { recursive: true });
    fs.writeFileSync(markerFile, JSON.stringify({ captureExcludeVersion: 2, updatedAt: "2026-10-26T00:00:00Z" }));
    // What the version-2 pass left: the captures and the share incoming folders, no inbox.
    foldMock.getProject.mockResolvedValue(
      project("proj-a", { exclude: [`${LEGACY_CAPTURES_DIRNAME}/**`, LEGACY_CAPTURE_FILENAME, incoming] }),
    );
    foldMock.updateProject.mockImplementation(async (id: string) => project(id));

    const result = await runFoldCaptureExcludeSweep({ mainWorkspace });

    expect(result.updated).toBe(1);
    const body = foldMock.updateProject.mock.calls[0][1] as { exclude?: string[] };
    expect(body.exclude).toContain("inbox/**");
    expect(body.exclude).toContain(incoming);
    const marker = JSON.parse(fs.readFileSync(markerFile, "utf-8")) as { captureExcludeVersion: number };
    expect(FOLD_CAPTURE_EXCLUDE_VERSION).toBe(3);
    expect(marker.captureExcludeVersion).toBe(3);
  });

  it("never reads index state and never queues indexing itself (#681)", async () => {
    const { runFoldCaptureExcludeSweep } = await import("../../runtime/src/knowledge/fold-workspace-excludes.js");
    await seedWorkspace("root-a", "proj-a");
    foldMock.getProject.mockImplementation(async (id: string) => project(id));
    foldMock.updateProject.mockImplementation(async (id: string) => project(id));

    await runFoldCaptureExcludeSweep({ mainWorkspace });

    // The pattern change is the source change; Fold decides what that costs.
    expect(foldMock.reindexProject).not.toHaveBeenCalled();
    expect(foldMock.getProjectStatus).not.toHaveBeenCalled();
    expect(foldMock.getProjectStats).not.toHaveBeenCalled();
    expect(foldMock.getProjectHealth).not.toHaveBeenCalled();
  });

  it("leaves a project that already carries the patterns alone", async () => {
    const { FOLD_WORKSPACE_ROOT_EXCLUDES, runFoldCaptureExcludeSweep } =
      await import("../../runtime/src/knowledge/fold-workspace-excludes.js");
    await seedWorkspace("root-a", "proj-a");
    foldMock.getProject.mockResolvedValue(project("proj-a", { exclude: [...FOLD_WORKSPACE_ROOT_EXCLUDES] }));

    const result = await runFoldCaptureExcludeSweep({ mainWorkspace });

    expect(result.unchanged).toBe(1);
    expect(foldMock.updateProject).not.toHaveBeenCalled();
  });

  it("skips a dead binding instead of failing the sweep", async () => {
    const { runFoldCaptureExcludeSweep } = await import("../../runtime/src/knowledge/fold-workspace-excludes.js");
    await seedWorkspace("root-a", "proj-gone");
    foldMock.getProject.mockRejectedValue(new Error("fold_api_error: not found (404)"));

    const result = await runFoldCaptureExcludeSweep({ mainWorkspace });

    // A project deleted out from under its row is fold-heal's business, not
    // this sweep's; it must not hold the marker back forever either.
    expect(result.ran).toBe(true);
    expect(result.missing).toBe(1);
    expect(foldMock.updateProject).not.toHaveBeenCalled();
  });

  it("leaves the marker unwritten when Fold could not answer, so the next boot retries", async () => {
    const { runFoldCaptureExcludeSweep } = await import("../../runtime/src/knowledge/fold-workspace-excludes.js");
    await seedWorkspace("root-a", "proj-a");
    foldMock.getProject.mockRejectedValue(new Error("connect ECONNREFUSED"));

    const first = await runFoldCaptureExcludeSweep({ mainWorkspace });
    expect(first.failed).toBe(1);

    foldMock.getProject.mockImplementation(async (id: string) => project(id));
    foldMock.updateProject.mockImplementation(async (id: string) => project(id));
    const second = await runFoldCaptureExcludeSweep({ mainWorkspace });

    expect(second.ran).toBe(true);
    expect(second.updated).toBe(1);
  });
});
