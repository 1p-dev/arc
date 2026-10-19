import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * old tracker #901: a Memory Space whose folder merely lost its workspace
 * registration was turned off for good ("not inside a registered workspace")
 * although its files and index were intact, and the operator was not told. It
 * recovered the moment the operator registered the same folder by hand.
 *
 * The provider now makes that registration itself, through the workspace
 * registry's owner, when it is safe, and tells the operator it did. When it is
 * not safe the fault stays, and says which folder to register.
 */

type WorkspaceRow = { id: string; name: string; localPath: string };

const mocks = vi.hoisted(() => ({
  row: {
    memory_id: "11111111-1111-4111-8111-111111111111",
    binding_version: 3,
    slug: "client-notes",
    title: "Client notes",
    workspace_path: "",
    system_root: "",
    audience: "internal" as const,
    purpose: "Client context",
    summary: null,
    categories: [],
    access_json: { audience: "internal", owners: [], agents: {} },
    fold_project: "client-notes",
    fold_project_id: "fold-client-notes",
    fold_endpoint_url: null,
    fold_token_var: null,
    is_legacy_engram: false,
    created_at: "2026-07-01T00:00:00.000Z",
    updated_at: "2026-09-01T00:00:00.000Z",
    last_indexed: null,
    threshold_files: 5,
    threshold_minutes: 60,
    sleep_enabled: true,
    last_sleep_at: null,
    last_sleep_started_at: null,
    sleep_run_id: null,
    sleep_pending_snapshot: [],
    sleep_fault_at: null,
    sleep_fault_reason: null,
    space_kind: "shared" as "shared" | "agent",
    owner_agent_id: null as string | null,
  },
  workspaces: [] as WorkspaceRow[],
  agentWorkspaceIds: {} as Record<string, string>,
  notices: [] as Array<{ message: string; urgency: string }>,
}));

vi.mock("../../runtime/src/knowledge/memory-systems.js", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  return {
    getMemorySystem: vi.fn((slug: string) => (slug === mocks.row.slug ? mocks.row : null)),
    listMemorySystems: vi.fn(() => [mocks.row]),
    contractFilesPresent: vi.fn((root: string) =>
      ["README.md", "READ.md", "WRITE.md", path.join("system", "access.json")].every((file) =>
        fs.existsSync(path.join(root, file)),
      ),
    ),
    memorySystemInboxPath: vi.fn(() => path.join(mocks.row.system_root, "memory", "inbox")),
    memorySystemRootIsLink: vi.fn(() => false),
    readMemorySystemSleepContract: vi.fn((_root: string, file: string) => `# ${file}`),
    readOptionalMemorySystemSleepSummary: vi.fn(() => null),
    readOptionalMemorySystemSleepRecall: vi.fn(() => null),
    readOptionalMemorySystemSleepNotes: vi.fn(() => null),
    readSettingsForSleep: vi.fn(() => ({
      sleep: { enabled: true, threshold_files: 5, threshold_minutes: 60 },
      memory_write_skill: null,
      zones: null,
      space_kind: mocks.row.space_kind,
      owner_agent_id: mocks.row.owner_agent_id,
    })),
    resolveNestedMemorySystemRoots: vi.fn(() => []),
    resolveZones: vi.fn(() => [{ path: "inbox", policy: "curated" }]),
  };
});

// Its own double, as the pending-work check is its own module (see memory-space-provider.test.ts).
vi.mock("../../runtime/src/knowledge/memory-space-pending-work.js", () => ({
  memorySystemPendingWork: vi.fn(async () => ({
    hasWork: false,
    inboxFiles: 0,
    inboxEntries: [],
    organizeOnce: [],
  })),
  pendingWorkSnapshot: vi.fn(() => []),
}));

vi.mock("../../runtime/src/context-sources/service.js", () => ({
  resolveMemorySystemFoldSourceId: vi.fn(() => "fold:client-notes"),
}));

vi.mock("../../runtime/src/projects/memory-connections.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/projects/memory-connections.js")>()),
  getGlobalMemoryConnection: vi.fn(() => null),
  listProjectMemoryConnections: vi.fn(() => []),
}));
vi.mock("../../runtime/src/projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/projects/store.js")>()),
  listProjects: vi.fn(() => []),
  listProjectsForEntity: vi.fn(() => []),
}));

vi.mock("../../runtime/src/workspaces/manager.js", () => ({
  workspaceList: vi.fn(async () => [...mocks.workspaces]),
  ensureNamedWorkspaceForLocalPath: vi.fn(async (params: { localPath: string; name: string }) => {
    const workspace = { id: "workspace-repaired", name: params.name, localPath: params.localPath };
    mocks.workspaces.push(workspace);
    return workspace;
  }),
  getAgentWorkspaceIdSync: vi.fn((agentId: string) => mocks.agentWorkspaceIds[agentId] ?? null),
}));

vi.mock("../../runtime/src/memory-spaces/operator-notice.js", () => ({
  notifyOperatorOfMemorySpace: vi.fn(async (notice: { message: string; urgency: string }) => {
    mocks.notices.push(notice);
  }),
}));

import { createMemorySpaceProvider } from "../../runtime/src/knowledge/memory-space-provider.js";
import { ensureNamedWorkspaceForLocalPath } from "../../runtime/src/workspaces/manager.js";

let sandbox: string;
let folder: string;

function scaffoldSpace(root: string): void {
  mkdirSync(join(root, "system"), { recursive: true });
  mkdirSync(join(root, "memory", "inbox"), { recursive: true });
  for (const file of ["README.md", "READ.md", "WRITE.md"]) {
    writeFileSync(join(root, file), `# ${file}\n`);
  }
  writeFileSync(join(root, "system", "access.json"), "{}\n");
}

beforeEach(() => {
  vi.clearAllMocks();
  sandbox = mkdtempSync(join(tmpdir(), "memory-workspace-gap-"));
  folder = join(sandbox, "client-notes");
  mocks.row.workspace_path = folder;
  mocks.row.system_root = folder;
  mocks.row.space_kind = "shared";
  mocks.row.owner_agent_id = null;
  mocks.workspaces = [];
  mocks.agentWorkspaceIds = {};
  mocks.notices = [];
  scaffoldSpace(folder);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(sandbox, { recursive: true, force: true });
});

describe("a Memory Space whose folder lost its workspace registration", () => {
  it("registers the intact Space's folder, carries on, and tells the operator", async () => {
    const snapshot = await createMemorySpaceProvider().getSnapshot({ slug: mocks.row.slug });

    expect(ensureNamedWorkspaceForLocalPath).toHaveBeenCalledWith(
      expect.objectContaining({
        localPath: folder,
        name: "client-notes",
        projectLinkMode: "owner-managed",
      }),
    );
    expect(snapshot?.workspace).toMatchObject({ id: "workspace-repaired", basePath: null });
    expect(mocks.notices).toEqual([
      expect.objectContaining({ urgency: "fyi", message: expect.stringContaining(folder) }),
    ]);
  });

  it("registers nothing a second time once the folder is registered", async () => {
    const provider = createMemorySpaceProvider();
    await provider.getSnapshot({ slug: mocks.row.slug });
    await provider.getSnapshot({ slug: mocks.row.slug });

    expect(ensureNamedWorkspaceForLocalPath).toHaveBeenCalledTimes(1);
    expect(mocks.notices).toHaveLength(1);
  });

  it("repairs an agent's Space while its owner still exists", async () => {
    mocks.row.space_kind = "agent";
    mocks.row.owner_agent_id = "lena";
    mocks.agentWorkspaceIds = { lena: "workspace-lena-elsewhere" };

    const snapshot = await createMemorySpaceProvider().getSnapshot({ slug: mocks.row.slug });

    expect(snapshot?.workspace.id).toBe("workspace-repaired");
  });

  it("keeps the fault for a deleted agent's Space, and says what to do", async () => {
    mocks.row.space_kind = "agent";
    mocks.row.owner_agent_id = "gone-agent";

    await expect(
      createMemorySpaceProvider().getSnapshot({ slug: mocks.row.slug }),
    ).rejects.toMatchObject({
      engramFailure: {
        scope: "memory_space",
        permanence: "permanent",
        code: "memory_workspace_not_registered",
        reason: expect.stringContaining('"gone-agent" no longer exists'),
        remediation: expect.stringContaining(folder),
      },
    });
    expect(ensureNamedWorkspaceForLocalPath).not.toHaveBeenCalled();
    expect(existsSync(folder)).toBe(true);
  });

  it("never registers a folder that holds Player One's own state", async () => {
    const root = join(sandbox, "spaces", "client-notes");
    scaffoldSpace(root);
    mocks.row.workspace_path = sandbox;
    mocks.row.system_root = root;
    vi.stubEnv("PLAYER_ONE_STATE_DIR", join(sandbox, "state"));

    await expect(
      createMemorySpaceProvider().getSnapshot({ slug: mocks.row.slug }),
    ).rejects.toMatchObject({
      engramFailure: {
        code: "memory_workspace_not_registered",
        reason: expect.stringContaining("also holds Player One's own state"),
      },
    });
    expect(ensureNamedWorkspaceForLocalPath).not.toHaveBeenCalled();
  });

  it("keeps the fault when the registered folder does not contain the Space", async () => {
    mocks.row.workspace_path = join(sandbox, "somewhere-else");

    await expect(
      createMemorySpaceProvider().getSnapshot({ slug: mocks.row.slug }),
    ).rejects.toMatchObject({
      engramFailure: {
        code: "memory_workspace_not_registered",
        remediation: expect.stringContaining(`contains ${folder}`),
      },
    });
    expect(ensureNamedWorkspaceForLocalPath).not.toHaveBeenCalled();
  });
});
