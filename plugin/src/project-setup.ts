import * as nodePath from "node:path";
import * as fs from "node:fs/promises";

import type { OpenClawPluginApi } from "easy/plugin-sdk";

import {
  DEFAULT_PROJECT_ID,
  assertProjectId,
  createProject,
  deleteProject,
  getProject,
  getProjectLink,
  listProjects,
  onProjectsChanged,
  resolveProjectIdByIdOrName,
  setProjectDefaultWorkspace,
  setProjectDefaultWorkspaceIfMissing,
  setProjectLink,
  type Project,
  type ProjectAvatar,
} from "easy/plugin-sdk/projects";
import { isStandaloneProjectWorkspaceId } from "easy/plugin-sdk/easy-projects-scope";
import type { Workspace } from "easy/plugin-sdk/easy-orchestration";
import { resolveWorkspaceBase } from "easy/plugin-sdk/easy-workspaces";
import {
  ensureDefaultWorkspace,
  ensureNamedWorkspaceForLocalPath,
  workspaceDelete,
  workspaceFindByLocalPath,
  workspaceGet,
  workspaceList,
} from "easy/plugin-sdk/easy-workspaces";

export type ProjectSetupCreateInput = {
  name: string;
  description?: string | null;
  avatar?: ProjectAvatar;
};

export type ProjectSetupResult = {
  project: Project;
  defaultWorkspace: Workspace;
  workspaceCreated: boolean;
};

export type ProjectDefaultsReconcileResult = {
  checked: number;
  provisioned: number;
  preserved: number;
  failures: Array<{ projectId: string; error: string }>;
};

export type ProjectDefaultWorkspaceReconcilerOptions = {
  onFailure?: (projectId: string, error: unknown) => void;
};

const setupState = globalThis as typeof globalThis & {
  __easyProjectWorkspaceSetupLocks?: Map<string, Promise<ProjectSetupResult>>;
  __easyProjectServiceCreateDepth?: number;
};
const setupLocks = (setupState.__easyProjectWorkspaceSetupLocks ??= new Map());

function createProjectForProvisioning(input: ProjectSetupCreateInput): Project {
  setupState.__easyProjectServiceCreateDepth =
    (setupState.__easyProjectServiceCreateDepth ?? 0) + 1;
  try {
    return createProject(input);
  } finally {
    setupState.__easyProjectServiceCreateDepth = Math.max(
      0,
      (setupState.__easyProjectServiceCreateDepth ?? 1) - 1,
    );
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function required(value: unknown, error: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(error);
  return value.trim();
}

export function canonicalProjectWorkspacePath(projectId: string): string {
  const canonicalProjectId = assertProjectId(projectId);
  const projectWorkspaceRoot = nodePath.resolve(resolveWorkspaceBase(), "projects");
  const localPath = nodePath.resolve(projectWorkspaceRoot, canonicalProjectId);
  const relativePath = nodePath.relative(projectWorkspaceRoot, localPath);
  if (
    !relativePath ||
    nodePath.isAbsolute(relativePath) ||
    relativePath === ".." ||
    relativePath.startsWith(`..${nodePath.sep}`)
  ) {
    throw new Error("project_workspace_path_outside_root");
  }
  return localPath;
}

function pathIsWithin(rootValue: string, targetValue: string): boolean {
  const relativePath = nodePath.relative(rootValue, targetValue);
  return (
    relativePath === "" ||
    (!nodePath.isAbsolute(relativePath) &&
      relativePath !== ".." &&
      !relativePath.startsWith(`..${nodePath.sep}`))
  );
}

/** Reject a pre-existing symlink or junction before it can become a Project default. */
async function assertCanonicalProjectWorkspaceFilesystemPath(localPath: string): Promise<void> {
  const projectWorkspaceRoot = nodePath.resolve(resolveWorkspaceBase(), "projects");
  await fs.mkdir(projectWorkspaceRoot, { recursive: true });
  const rootRealPath = await fs.realpath(projectWorkspaceRoot);

  let localStat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    localStat = await fs.lstat(localPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return;
    throw error;
  }
  if (localStat.isSymbolicLink()) throw new Error("project_workspace_path_symlink");

  const localRealPath = await fs.realpath(localPath);
  if (!pathIsWithin(rootRealPath, localRealPath)) {
    throw new Error("project_workspace_path_outside_root");
  }
}

async function pathExists(value: string): Promise<boolean> {
  try {
    await fs.stat(value);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

function projectProvisioningRecoveryError(projectId: string, error: unknown): Error {
  return new Error(
    `project_provisioning_recovery_required: Project '${projectId}' was kept because its failed default Workspace setup could not be fully cleaned up. The boot reconciler can retry it safely. Original error: ${errorMessage(error)}`,
  );
}

async function failedProjectProvisioningWasFullyCleaned(input: {
  projectId: string;
  canonicalPathExistedBefore: boolean | null;
}): Promise<boolean> {
  if (input.canonicalPathExistedBefore === null) return false;
  try {
    const localPath = canonicalProjectWorkspacePath(input.projectId);
    if (await workspaceFindByLocalPath(localPath)) return false;
    return input.canonicalPathExistedBefore || !(await pathExists(localPath));
  } catch {
    return false;
  }
}

function assertDefaultWorkspaceAccess(projectId: string, workspace: Workspace): void {
  if (!isStandaloneProjectWorkspaceId(workspace.id)) {
    throw new Error(
      "project_default_workspace_must_be_standalone: choose a Workspace that is not owned by an agent or Memory Space",
    );
  }
  const link = getProjectLink(projectId, "workspace", workspace.id);
  if (link?.access !== "manage") {
    throw new Error(
      "project_default_workspace_requires_manage: add the Workspace to this Project with manage access before selecting it",
    );
  }
}

async function resolveWorkspaceByIdSlugOrName(value: string): Promise<Workspace> {
  const direct = await workspaceGet(value);
  if (direct) return direct;
  const matches = (await workspaceList()).filter(
    (workspace) => workspace.name.trim().toLocaleLowerCase() === value.toLocaleLowerCase(),
  );
  if (matches.length === 0) throw new Error("workspace_not_found");
  if (matches.length > 1) throw new Error("workspace_name_ambiguous");
  return matches[0];
}

/** Resolve a Project default without mutating or silently falling back. */
export async function resolveProjectDefaultWorkspace(projectValue: string): Promise<Workspace> {
  const projectId = resolveProjectIdByIdOrName(projectValue);
  const project = getProject(projectId);
  if (!project?.defaultWorkspaceId) {
    throw new Error(
      "project_default_workspace_missing: run project_admin set_default_workspace without a workspace to repair this Project",
    );
  }
  const workspace = await workspaceGet(project.defaultWorkspaceId);
  if (!workspace) {
    throw new Error(
      "project_default_workspace_not_found: select another standalone Workspace or repair the Project default",
    );
  }
  assertDefaultWorkspaceAccess(projectId, workspace);
  return workspace;
}

async function provisionMissingProjectDefaultWorkspace(
  project: Project,
): Promise<ProjectSetupResult> {
  if (project.defaultWorkspaceId) {
    return {
      project,
      defaultWorkspace: await resolveProjectDefaultWorkspace(project.id),
      workspaceCreated: false,
    };
  }

  if (project.id === DEFAULT_PROJECT_ID) {
    const workspace = await ensureDefaultWorkspace();
    if (!isStandaloneProjectWorkspaceId(workspace.id)) {
      throw new Error("default_project_workspace_not_standalone");
    }
    setProjectLink({
      projectId: project.id,
      entityType: "workspace",
      entityId: workspace.id,
      access: "manage",
    });
    const updated = setProjectDefaultWorkspaceIfMissing(project.id, workspace.id);
    if (updated.defaultWorkspaceId === workspace.id) {
      return { project: updated, defaultWorkspace: workspace, workspaceCreated: false };
    }
    return {
      project: updated,
      defaultWorkspace: await resolveProjectDefaultWorkspace(project.id),
      workspaceCreated: false,
    };
  }

  const localPath = canonicalProjectWorkspacePath(project.id);
  await assertCanonicalProjectWorkspaceFilesystemPath(localPath);
  const existing = await workspaceFindByLocalPath(localPath);
  const localPathExisted = await pathExists(localPath);
  let workspace: Workspace | null = null;
  let workspaceCreated = false;
  try {
    workspace = await ensureNamedWorkspaceForLocalPath({
      localPath,
      name: `${project.name} Workspace`,
      description: `Default Workspace for ${project.name}`,
      isManual: false,
      projectIds: [project.id],
      projectLinkMode: "standalone",
    });
    await assertCanonicalProjectWorkspaceFilesystemPath(localPath);
    workspaceCreated = existing === null;
    if (!isStandaloneProjectWorkspaceId(workspace.id)) {
      throw new Error("canonical_project_workspace_is_owner_bound");
    }
    setProjectLink({
      projectId: project.id,
      entityType: "workspace",
      entityId: workspace.id,
      access: "manage",
    });
    const updated = setProjectDefaultWorkspaceIfMissing(project.id, workspace.id);
    if (updated.defaultWorkspaceId === workspace.id) {
      return { project: updated, defaultWorkspace: workspace, workspaceCreated };
    }

    const selected = await resolveProjectDefaultWorkspace(project.id);
    if (workspaceCreated) {
      await workspaceDelete(workspace.id);
      if (!localPathExisted) await fs.rm(localPath, { recursive: true, force: true });
    }
    return { project: updated, defaultWorkspace: selected, workspaceCreated: false };
  } catch (error) {
    if (!existing) {
      try {
        const createdWorkspace = workspace ?? (await workspaceFindByLocalPath(localPath));
        if (createdWorkspace) await workspaceDelete(createdWorkspace.id);
        if (!localPathExisted) {
          await fs.rm(localPath, { recursive: true, force: true });
        }
      } catch {
        // Leave any uncertain path intact. Boot reconciliation can retry the
        // database repair without risking operator files.
      }
    }
    throw error;
  }
}

/**
 * Ensure one Project has a valid default Workspace. Existing non-null choices
 * are validated and preserved; only a missing choice is provisioned.
 */
export async function ensureProjectDefaultWorkspace(
  projectValue: string,
): Promise<ProjectSetupResult> {
  const projectId = resolveProjectIdByIdOrName(projectValue);
  const current = setupLocks.get(projectId);
  if (current) return current;
  const pending = (async () => {
    const project = getProject(projectId);
    if (!project) throw new Error("project_not_found");
    return provisionMissingProjectDefaultWorkspace(project);
  })();
  setupLocks.set(projectId, pending);
  try {
    return await pending;
  } finally {
    if (setupLocks.get(projectId) === pending) setupLocks.delete(projectId);
  }
}

/** Create a Project and compensate fully if its mandatory Workspace cannot be provisioned. */
export async function createProvisionedProject(
  input: ProjectSetupCreateInput,
): Promise<ProjectSetupResult> {
  const project = createProjectForProvisioning(input);
  let canonicalPathExistedBefore: boolean | null = null;
  try {
    canonicalPathExistedBefore = await pathExists(canonicalProjectWorkspacePath(project.id));
    return await ensureProjectDefaultWorkspace(project.id);
  } catch (error) {
    const fullyCleaned = await failedProjectProvisioningWasFullyCleaned({
      projectId: project.id,
      canonicalPathExistedBefore,
    });
    if (!fullyCleaned) {
      throw projectProvisioningRecoveryError(project.id, error);
    }
    try {
      deleteProject(project.id);
    } catch {
      throw projectProvisioningRecoveryError(project.id, error);
    }
    throw error;
  }
}

/** Fill defaults missing on an existing deployment without replacing user choices. */
export async function ensureProjectDefaults(): Promise<ProjectDefaultsReconcileResult> {
  const projects = listProjects();
  const result: ProjectDefaultsReconcileResult = {
    checked: projects.length,
    provisioned: 0,
    preserved: 0,
    failures: [],
  };
  for (const project of projects) {
    if (project.defaultWorkspaceId) {
      try {
        await resolveProjectDefaultWorkspace(project.id);
        result.preserved += 1;
      } catch (error) {
        result.failures.push({ projectId: project.id, error: errorMessage(error) });
      }
      continue;
    }
    try {
      await ensureProjectDefaultWorkspace(project.id);
      result.provisioned += 1;
    } catch (error) {
      result.failures.push({ projectId: project.id, error: errorMessage(error) });
    }
  }
  return result;
}

/**
 * Cover compatibility callers which still use the gateway's built-in
 * project.create method. Creation itself remains gateway-owned; this listener
 * asynchronously adds the plugin-owned Workspace resources afterwards.
 */
export function registerProjectDefaultWorkspaceReconciler(
  options: ProjectDefaultWorkspaceReconcilerOptions = {},
): () => void {
  return onProjectsChanged((event) => {
    const projectId = event.projectId;
    if (
      event.action !== "create" ||
      !projectId ||
      (setupState.__easyProjectServiceCreateDepth ?? 0) > 0
    ) return;
    void ensureProjectDefaultWorkspace(projectId).catch((error) => {
      options.onFailure?.(projectId, error);
    });
  });
}

/** Select an existing valid default, or provision the canonical one when omitted. */
export async function setManagedProjectDefaultWorkspace(input: {
  project: string;
  workspace?: string;
}): Promise<ProjectSetupResult> {
  const projectId = resolveProjectIdByIdOrName(required(input.project, "project_id_required"));
  if (!input.workspace?.trim()) return ensureProjectDefaultWorkspace(projectId);
  const workspace = await resolveWorkspaceByIdSlugOrName(input.workspace.trim());
  assertDefaultWorkspaceAccess(projectId, workspace);
  return {
    project: setProjectDefaultWorkspace(projectId, workspace.id),
    defaultWorkspace: workspace,
    workspaceCreated: false,
  };
}

function readAvatar(value: unknown): ProjectAvatar | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object") throw new Error("invalid_project_avatar");
  return value as ProjectAvatar;
}

export function registerProjectSetupRpcs(api: OpenClawPluginApi): void {
  api.registerGatewayMethod("project.setup.create", async ({ params, respond }: any) => {
    try {
      const input = (params ?? {}) as Record<string, unknown>;
      const result = await createProvisionedProject({
        name: required(input.name, "project_name_required"),
        description:
          typeof input.description === "string" || input.description === null
            ? input.description
            : null,
        ...(input.avatar !== undefined ? { avatar: readAvatar(input.avatar) } : {}),
      });
      respond(true, { ...result, created: true });
    } catch (error) {
      const message = errorMessage(error);
      respond(false, { error: message.split(":", 1)[0], message });
    }
  });
}
