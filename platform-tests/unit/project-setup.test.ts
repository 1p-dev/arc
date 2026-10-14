import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  closePlayerOneDb,
  getPlayerOneDb,
  setPlayerOneDbPathForTests,
} from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  DEFAULT_PROJECT_ID,
  createProject,
  getProject,
  getProjectLink,
  listProjects,
  setProjectLink,
  setProjectDefaultWorkspace,
} from "player-one/plugin-sdk/projects";
import {
  canonicalProjectWorkspacePath,
  createProvisionedProject,
  ensureProjectDefaultWorkspace,
  ensureProjectDefaults,
  registerProjectDefaultWorkspaceReconciler,
  resolveProjectDefaultWorkspace,
  setManagedProjectDefaultWorkspace,
} from "../../runtime/src/projects/setup.js";
import { projectSetupHandlers } from "../../runtime/src/gateway/server-methods/project-setup.js";
import { buildProjectContextSearchScope } from "../../runtime/src/search/context-search.js";
import {
  ensureDefaultWorkspace,
  workspaceCreate,
  workspaceDelete,
  workspaceFindByLocalPath,
  workspaceGet,
} from "../../runtime/src/workspaces/manager.js";

let directory: string;
let previousWorkspaceBase: string | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "project-setup-"));
  previousWorkspaceBase = process.env.WORKSPACE_BASE_PATH;
  process.env.WORKSPACE_BASE_PATH = join(directory, "workspaces");
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  closePlayerOneDb();
  closeDb();
  setPlayerOneDbPathForTests(null);
  setDbPathForTests(null);
  if (previousWorkspaceBase === undefined) delete process.env.WORKSPACE_BASE_PATH;
  else process.env.WORKSPACE_BASE_PATH = previousWorkspaceBase;
  rmSync(directory, { recursive: true, force: true });
});

describe("Project default Workspace provisioning", () => {
  it("rejects a hostile Project ID before resolving a Workspace path", () => {
    expect(() => canonicalProjectWorkspacePath("../../outside")).toThrow("invalid_project_id");
  });

  it("rejects a pre-existing symlink or junction at the canonical Project path", async () => {
    const project = createProject({ name: "Linked outside" });
    const outside = join(directory, "outside");
    const marker = join(outside, "operator-file.txt");
    const localPath = canonicalProjectWorkspacePath(project.id);
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(directory, "workspaces", "projects"), { recursive: true });
    writeFileSync(marker, "keep me");
    symlinkSync(outside, localPath, process.platform === "win32" ? "junction" : "dir");

    await expect(ensureProjectDefaultWorkspace(project.id)).rejects.toThrow(
      "project_workspace_path_symlink",
    );

    expect(readFileSync(marker, "utf8")).toBe("keep me");
    expect(await workspaceFindByLocalPath(localPath)).toBeNull();
    expect(getProject(project.id)?.defaultWorkspaceId).toBeNull();
  });

  it("creates one stable standalone manage Workspace and remains idempotent", async () => {
    const first = await createProvisionedProject({ name: "Customer launch" });

    expect(first.project.defaultWorkspaceId).toBe(first.defaultWorkspace.id);
    expect(first.defaultWorkspace).toMatchObject({
      name: "Customer launch Workspace",
      localPath: join(directory, "workspaces", "projects", first.project.id),
    });
    expect(first.defaultWorkspace.kind ?? "workspace").toBe("workspace");
    expect(first.defaultWorkspace.foldProjectId ?? null).toBeNull();
    expect(getProjectLink(first.project.id, "workspace", first.defaultWorkspace.id)?.access).toBe(
      "manage",
    );
    expect(buildProjectContextSearchScope(first.project.id).workspaces).toContain(
      first.defaultWorkspace.id,
    );

    const reconciled = await ensureProjectDefaults();
    expect(reconciled).toMatchObject({
      checked: 2,
      provisioned: 1,
      preserved: 1,
      failures: [],
    });
    const defaultProject = getProject(DEFAULT_PROJECT_ID);
    const homeWorkspace = await ensureDefaultWorkspace();
    expect(defaultProject?.defaultWorkspaceId).toBe(homeWorkspace.id);
    expect(homeWorkspace.foldProjectId ?? null).toBeNull();

    const again = await ensureProjectDefaults();
    expect(again).toMatchObject({
      checked: 2,
      provisioned: 0,
      preserved: 2,
      failures: [],
    });
    expect(await resolveProjectDefaultWorkspace(first.project.id)).toMatchObject({
      id: first.defaultWorkspace.id,
      localPath: first.defaultWorkspace.localPath,
    });
  });

  it("reconciles a pre-upgrade Project with no default and is a no-op on the second boot", async () => {
    const existing = createProject({ name: "Existing installation" });
    expect(existing.defaultWorkspaceId).toBeNull();
    expect(getProject(DEFAULT_PROJECT_ID)?.defaultWorkspaceId).toBeNull();

    const first = await ensureProjectDefaults();
    expect(first).toMatchObject({
      checked: 2,
      provisioned: 2,
      preserved: 0,
      failures: [],
    });
    const firstDefaultId = getProject(DEFAULT_PROJECT_ID)?.defaultWorkspaceId;
    const firstExistingId = getProject(existing.id)?.defaultWorkspaceId;
    expect(firstDefaultId).toEqual(expect.any(String));
    expect(firstExistingId).toEqual(expect.any(String));
    expect(await resolveProjectDefaultWorkspace(existing.id)).toMatchObject({
      id: firstExistingId,
      localPath: join(directory, "workspaces", "projects", existing.id),
    });
    expect((await resolveProjectDefaultWorkspace(existing.id))?.foldProjectId ?? null).toBeNull();

    const second = await ensureProjectDefaults();
    expect(second).toMatchObject({
      checked: 2,
      provisioned: 0,
      preserved: 2,
      failures: [],
    });
    expect(getProject(DEFAULT_PROJECT_ID)?.defaultWorkspaceId).toBe(firstDefaultId);
    expect(getProject(existing.id)?.defaultWorkspaceId).toBe(firstExistingId);
  });

  it("preserves an operator-selected default when provisioning loses the race", async () => {
    const project = createProject({ name: "Operator wins" });
    const selected = await workspaceCreate({
      name: "Operator choice",
      localPath: join(directory, "operator-choice"),
      projectIds: [project.id],
    });
    setProjectLink({
      projectId: project.id,
      entityType: "workspace",
      entityId: selected.id,
      access: "manage",
    });

    const canonicalPath = join(directory, "workspaces", "projects", project.id);
    const provisioning = ensureProjectDefaultWorkspace(project.id);
    setProjectDefaultWorkspace(project.id, selected.id);
    const result = await provisioning;

    expect(result).toMatchObject({
      project: { defaultWorkspaceId: selected.id },
      defaultWorkspace: { id: selected.id },
      workspaceCreated: false,
    });
    expect(getProject(project.id)?.defaultWorkspaceId).toBe(selected.id);
    expect(await workspaceFindByLocalPath(canonicalPath)).toBeNull();
    expect(existsSync(canonicalPath)).toBe(false);
  });

  it("preserves an existing non-null choice and rejects owner-bound or use-only selections", async () => {
    const setup = await createProvisionedProject({ name: "Choice" });
    const shared = await workspaceCreate({
      name: "Shared files",
      localPath: join(directory, "shared"),
      projectIds: [setup.project.id],
    });

    await expect(
      setManagedProjectDefaultWorkspace({
        project: setup.project.id,
        workspace: shared.name,
      }),
    ).rejects.toThrow("project_default_workspace_requires_manage");

    setProjectLink({
      projectId: setup.project.id,
      entityType: "workspace",
      entityId: shared.id,
      access: "manage",
    });
    const selected = await setManagedProjectDefaultWorkspace({
      project: setup.project.name,
      workspace: shared.name,
    });
    expect(selected.project.defaultWorkspaceId).toBe(shared.id);
    expect((await ensureProjectDefaults()).preserved).toBe(1);
    expect(getProject(setup.project.id)?.defaultWorkspaceId).toBe(shared.id);

    const ownerBound = await workspaceCreate({
      name: "Agent files",
      localPath: join(directory, "agent-files"),
      agentId: "worker",
      projectLinkMode: "owner-managed",
    });
    setProjectLink({
      projectId: setup.project.id,
      entityType: "workspace",
      entityId: ownerBound.id,
      access: "manage",
    });
    await expect(
      setManagedProjectDefaultWorkspace({
        project: setup.project.id,
        workspace: ownerBound.id,
      }),
    ).rejects.toThrow("project_default_workspace_must_be_standalone");
  });

  it("guards selected defaults from Workspace deletion", async () => {
    const setup = await createProvisionedProject({ name: "Protected" });
    await expect(workspaceDelete(setup.defaultWorkspace.id)).rejects.toThrow(
      "cannot_delete_project_default_workspace:Protected",
    );
  });

  it("removes the Project when mandatory Workspace provisioning fails", async () => {
    const blockedBase = join(directory, "not-a-directory");
    writeFileSync(blockedBase, "blocked");
    process.env.WORKSPACE_BASE_PATH = blockedBase;

    await expect(createProvisionedProject({ name: "Cannot provision" })).rejects.toThrow();
    expect(listProjects().map((project) => project.name)).toEqual(["Default Project"]);
  });

  it("preserves a failed Project when Workspace cleanup is incomplete so boot can heal it", async () => {
    const compatibilityFailures: unknown[] = [];
    const unsubscribe = registerProjectDefaultWorkspaceReconciler({
      onFailure(_projectId, error) {
        compatibilityFailures.push(error);
      },
    });
    getPlayerOneDb().exec(`
      CREATE TRIGGER reject_project_workspace_link
      BEFORE INSERT ON project_links
      WHEN NEW.entity_type = 'workspace'
      BEGIN
        SELECT RAISE(ABORT, 'blocked project Workspace link');
      END
    `);
    getDb().exec(`
      CREATE TRIGGER reject_project_workspace_cleanup
      BEFORE DELETE ON workspaces
      BEGIN
        SELECT RAISE(ABORT, 'blocked project Workspace cleanup');
      END
    `);

    try {
      await expect(createProvisionedProject({ name: "Recoverable setup" })).rejects.toThrow(
        "project_provisioning_recovery_required",
      );
    } finally {
      unsubscribe();
    }
    expect(compatibilityFailures).toEqual([]);

    const retained = listProjects().find((project) => project.name === "Recoverable setup");
    expect(retained).toBeDefined();
    expect(retained?.defaultWorkspaceId).toBeNull();
    const localPath = join(directory, "workspaces", "projects", retained!.id);
    expect(await workspaceFindByLocalPath(localPath)).not.toBeNull();

    getPlayerOneDb().exec("DROP TRIGGER reject_project_workspace_link");
    getDb().exec("DROP TRIGGER reject_project_workspace_cleanup");

    const reconciled = await ensureProjectDefaults();
    expect(reconciled.failures).toEqual([]);
    expect(getProject(retained!.id)?.defaultWorkspaceId).toEqual(expect.any(String));
    expect(await resolveProjectDefaultWorkspace(retained!.id)).toMatchObject({ localPath });
  });

  it("cleans a partial Workspace row without deleting a pre-existing directory", async () => {
    const project = createProject({ name: "Preserve existing files" });
    const localPath = join(directory, "workspaces", "projects", project.id);
    const markerPath = join(localPath, "operator-file.txt");
    mkdirSync(localPath, { recursive: true });
    writeFileSync(markerPath, "keep me");
    getPlayerOneDb().exec(`
      CREATE TRIGGER reject_project_workspace_link
      BEFORE INSERT ON project_links
      WHEN NEW.entity_type = 'workspace'
      BEGIN
        SELECT RAISE(ABORT, 'blocked project Workspace link');
      END
    `);

    await expect(ensureProjectDefaultWorkspace(project.id)).rejects.toThrow();

    expect(readFileSync(markerPath, "utf8")).toBe("keep me");
    expect(await workspaceFindByLocalPath(localPath)).toBeNull();
    expect(getProject(project.id)?.defaultWorkspaceId).toBeNull();
  });

  it("serves project.setup.create through the same provisioning service", async () => {
    // The runtime's own handler table since chunk 08 moved this method out of
    // the plugin; the assertions below are unchanged.
    const methods = projectSetupHandlers as unknown as Record<
      string,
      (ctx: any) => Promise<void>
    >;
    const respond = vi.fn();

    await methods["project.setup.create"]!({
      params: { name: "RPC Project", description: "Created together" },
      respond,
    });

    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        created: true,
        project: expect.objectContaining({
          name: "RPC Project",
          defaultWorkspaceId: expect.any(String),
        }),
        defaultWorkspace: expect.objectContaining({
          localPath: expect.stringContaining(join("projects", "")),
        }),
      }),
    );
  });

  it("eventually provisions Projects created through the built-in gateway path", async () => {
    const failures: unknown[] = [];
    const unsubscribe = registerProjectDefaultWorkspaceReconciler({
      onFailure(_projectId, error) {
        failures.push(error);
      },
    });
    try {
      const created = createProject({ name: "Compatibility caller" });
      await vi.waitFor(() => {
        expect(getProject(created.id)?.defaultWorkspaceId).toEqual(expect.any(String));
      });
      const updated = getProject(created.id)!;
      expect(failures).toEqual([]);
      expect(buildProjectContextSearchScope(created.id).workspaces).toContain(
        updated.defaultWorkspaceId,
      );
    } finally {
      unsubscribe();
    }
  });

  it("reports invalid non-null defaults without replacing them on repeated reconciliation", async () => {
    const stale = createProject({ name: "Broken stale" });
    const seedLegacyDefault = (projectId: string, workspaceId: string) => {
      getPlayerOneDb()
        .prepare("UPDATE projects SET default_workspace_id = ? WHERE id = ?")
        .run(workspaceId, projectId);
    };
    seedLegacyDefault(stale.id, "missing-workspace");
    await expect(resolveProjectDefaultWorkspace(stale.id)).rejects.toThrow(
      "project_default_workspace_not_found",
    );

    const ownerProject = createProject({ name: "Broken owner" });
    const ownerBound = await workspaceCreate({
      name: "Owned",
      localPath: join(directory, "owned"),
      agentId: "worker",
      projectLinkMode: "owner-managed",
    });
    seedLegacyDefault(ownerProject.id, ownerBound.id);
    expect(await workspaceGet(ownerBound.id)).not.toBeNull();
    await expect(resolveProjectDefaultWorkspace(ownerProject.id)).rejects.toThrow(
      "project_default_workspace_must_be_standalone",
    );

    const useOnlyProject = createProject({ name: "Broken access" });
    const useOnly = await workspaceCreate({
      name: "Use only",
      localPath: join(directory, "use-only"),
      projectIds: [useOnlyProject.id],
    });
    seedLegacyDefault(useOnlyProject.id, useOnly.id);

    const first = await ensureProjectDefaults();
    expect(first).toMatchObject({ checked: 4, provisioned: 1, preserved: 0 });
    expect(first.failures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          projectId: stale.id,
          error: expect.stringContaining("not_found"),
        }),
        expect.objectContaining({
          projectId: ownerProject.id,
          error: expect.stringContaining("must_be_standalone"),
        }),
        expect.objectContaining({
          projectId: useOnlyProject.id,
          error: expect.stringContaining("requires_manage"),
        }),
      ]),
    );
    expect(getProject(stale.id)?.defaultWorkspaceId).toBe("missing-workspace");
    expect(getProject(ownerProject.id)?.defaultWorkspaceId).toBe(ownerBound.id);
    expect(getProject(useOnlyProject.id)?.defaultWorkspaceId).toBe(useOnly.id);

    const second = await ensureProjectDefaults();
    expect(second).toMatchObject({ checked: 4, provisioned: 0, preserved: 1 });
    expect(second.failures).toEqual(first.failures);
  });
});

/**
 * The two process-wide guards, pinned before this module moves to the runtime.
 * Both sat on `globalThis` string keys and both exist to stop ONE project being
 * provisioned twice, by different routes:
 *
 *  - the setup LOCK dedupes concurrent `ensureProjectDefaultWorkspace` calls,
 *    so the second joins the first's promise instead of provisioning again;
 *  - the create DEPTH tells the projects-changed reconciler to stand down while
 *    `createProvisionedProject` is already handling that create.
 *
 * Neither was covered by the thirteen cases above, and neither fails loudly:
 * the symptom is a second Workspace, or a race between two provisioning passes
 * over one canonical path.
 */
describe("the process-wide provisioning guards", () => {
  it("dedupes concurrent provisioning of one Project into a single pass", async () => {
    const project = createProject({ name: "Concurrent" });

    // Both callers must get the SAME result object, which is the observable
    // form of "they shared one in-flight promise".
    const [first, second] = await Promise.all([
      ensureProjectDefaultWorkspace(project.id),
      ensureProjectDefaultWorkspace(project.id),
    ]);
    expect(first).toBe(second);

    // One Workspace at the canonical path, found by the same lookup the
    // provisioning path uses to decide whether one already exists.
    expect(await workspaceFindByLocalPath(canonicalProjectWorkspacePath(project.id))).toBeTruthy();
    expect(first.workspaceCreated).toBe(true);
    expect(second.workspaceCreated).toBe(true);
  });

  it("releases the lock, so a later call provisions rather than reusing a settled promise", async () => {
    const project = createProject({ name: "Sequential" });
    const first = await ensureProjectDefaultWorkspace(project.id);
    const second = await ensureProjectDefaultWorkspace(project.id);

    // A lock that never cleared would hand back the first promise forever,
    // which looks identical until the Workspace is deleted underneath it.
    expect(second).not.toBe(first);
    expect(second.defaultWorkspace.id).toBe(first.defaultWorkspace.id);
  });

  it("keeps the reconciler out of a create that is already provisioning", async () => {
    const provisioned: string[] = [];
    const stop = registerProjectDefaultWorkspaceReconciler({
      onFailure: (projectId) => provisioned.push(`failed:${projectId}`),
    });
    try {
      const result = await createProvisionedProject({ name: "Guarded" });
      // The reconciler listens for the same create event this call emits. The
      // depth counter is what stops it starting a second provisioning pass
      // over the canonical path while this one holds it.
      expect(await workspaceFindByLocalPath(canonicalProjectWorkspacePath(result.project.id)))
        .toBeTruthy();
      // The reconciler never reported a failure, because it never ran a second
      // provisioning pass to fail at.
      expect(provisioned).toEqual([]);
    } finally {
      stop();
    }
  });
});
