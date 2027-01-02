import type { GatewayClient } from "../gateway/client";
import { normalizeInitialsAvatarValue } from "../lib/initials-avatar";
import { preparePictureBlob } from "../lib/picture-upload";
import { ResourceMonitor } from "./resource-monitor";

export const DEFAULT_PROJECT_ID = "00000000-0000-0000-0000-000000000000";
export const DEFAULT_PROJECT_NAME = "Default Project";

export type ProjectEntityType =
  | "agent"
  | "workspace"
  | "memory"
  | "job"
  | "flow"
  | "scheduled_task"
  | "contact_list"
  | "team";

export interface ProjectCounts {
  agent: number;
  workspace: number;
  memory: number;
  job: number;
  flow: number;
  scheduled_task: number;
  contact_list: number;
  team: number;
}

export type ProjectAvatar =
  | { kind: "default" }
  | { kind: "initials"; value?: string }
  | { kind: "icon"; value: string }
  | { kind: "image"; value: string };

export interface Project {
  id: string;
  name: string;
  description: string | null;
  avatar: ProjectAvatar;
  defaultWorkspaceId: string | null;
  /** The project's parent, or null at the top level. Read through `lib/project-tree.ts`. */
  parentId: string | null;
  /** Optional account pool IDs this project's agents may use freely (saved order preserved): without `defaultPoolId`, the first entry is the project's pool; absent allows only `defaultPoolId`, or Default Pool without one. */
  allowedPools?: string[];
  /** The saved allowed pools can't be read: the project's chats stop until its pools are chosen again. */
  allowedPoolsUnreadable?: true;
  /** Optional default account pool ID for this project; absent uses the first entry of `allowedPools`, or falls back to the agent/Default/harness pool when neither is set. */
  defaultPoolId?: string;
  createdAt: string;
  updatedAt: string;
  counts: ProjectCounts;
}

export interface ProjectSetupWorkspace {
  id: string;
  slug: string;
  name: string;
  localPath: string;
}

export interface ProjectSetupResult {
  project: Project;
  defaultWorkspace: ProjectSetupWorkspace;
  workspaceCreated: boolean;
  created: true;
}

export interface CreateProjectInput {
  name: string;
  description?: string;
  avatar?: Exclude<ProjectAvatar, { kind: "image" }>;
  /** A project id to file the new project under; absent or null is the top level. */
  parentId?: string | null;
}

export interface ProjectLink {
  projectId: string;
  entityType: ProjectEntityType;
  entityId: string;
  createdAt?: string;
  mutable?: boolean;
}

export interface ProjectsState {
  projects: Project[];
  pinnedProjectIds: string[];
  /** How many levels the project tree may have (`project.list`'s `maxProjectDepth`). */
  maxProjectDepth: number;
}

/**
 * The tree depth assumed when `project.list` names none: one level, a runtime
 * with no project parents, so no parent is ever offered.
 */
const FLAT_PROJECT_DEPTH = 1;

type ProjectWire = Omit<Project, "avatar" | "defaultWorkspaceId" | "parentId"> & {
  avatar?: ProjectAvatar;
  /** Compatibility with runtimes from before Project Workspace defaults. */
  defaultWorkspaceId?: string | null;
  /** Absent from runtimes from before project parents: the top level. */
  parentId?: unknown;
  /** Compatibility with runtimes from before project avatars. */
  icon?: string | null;
};

function normalizeProject(project: ProjectWire): Project {
  const rawAvatar = project.avatar ?? (
    project.icon
      ? { kind: "icon" as const, value: `lucide:${project.icon}` }
      : { kind: "default" as const }
  );
  const avatar: ProjectAvatar = rawAvatar.kind === "initials"
    ? (() => {
        const value = normalizeInitialsAvatarValue(rawAvatar.value);
        return value ? { kind: "initials", value } : { kind: "initials" };
      })()
    : rawAvatar;
  // The wire boundary: the one place outside lib/project-tree.ts that reads
  // a project's parent, to parse it.
  const parentId = typeof project.parentId === "string" && project.parentId ? project.parentId : null;
  const defaultPoolId =
    typeof project.defaultPoolId === "string" && project.defaultPoolId.trim()
      ? project.defaultPoolId.trim().toLowerCase()
      : undefined;
  const allowedPools = Array.isArray(project.allowedPools)
    ? [...new Set(
        project.allowedPools
          .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
          .map((entry) => entry.trim().toLowerCase()),
      )]
    : undefined;
  const normalized: Project = {
    ...project,
    avatar,
    defaultWorkspaceId: project.defaultWorkspaceId ?? null,
    parentId,
  };
  if (defaultPoolId) {
    normalized.defaultPoolId = defaultPoolId;
  } else {
    delete normalized.defaultPoolId;
  }
  if (allowedPools && allowedPools.length > 0) {
    normalized.allowedPools = allowedPools;
  } else {
    delete normalized.allowedPools;
  }
  return normalized;
}

function parseMaxProjectDepth(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : FLAT_PROJECT_DEPTH;
}

/** Pauses before each retry of a failed first `project.list`; the last repeats. */
const FIRST_LOAD_RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

export class ProjectsMonitor extends ResourceMonitor<ProjectsState> {
  private orchestrationUnsub: (() => void) | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private loadOutcomeUnsubs: Array<() => void> = [];
  private firstLoadRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private firstLoadRetries = 0;

  override start(gateway: GatewayClient): void {
    super.start(gateway);
    // Until the first list lands the project scope is unresolved, and the
    // route guard renders nothing, so a failed first load must not wait for a
    // reconnect that may never come: it is retried with a growing pause. A
    // failed refresh is not retried here, because the list already held stays
    // in use and the next `projects.updated` refreshes it.
    this.loadOutcomeUnsubs = [
      this.on("error", () => this.scheduleFirstLoadRetry()),
      this.on("change", () => {
        this.firstLoadRetries = 0;
        this.clearFirstLoadRetry();
      }),
    ];
    this.orchestrationUnsub?.();
    this.orchestrationUnsub = gateway.on("projects.updated", (event) => {
      const pinEvent = event as {
        action?: unknown;
        projectId?: unknown;
        pinned?: unknown;
      };
      if (
        pinEvent.action === "pin_set" &&
        typeof pinEvent.projectId === "string" &&
        typeof pinEvent.pinned === "boolean"
      ) {
        this.setPinnedProject(pinEvent.projectId, pinEvent.pinned);
        return;
      }
      this.debouncedRefresh();
    });
  }

  override stop(): void {
    this.orchestrationUnsub?.();
    this.orchestrationUnsub = null;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    for (const unsub of this.loadOutcomeUnsubs) unsub();
    this.loadOutcomeUnsubs = [];
    this.clearFirstLoadRetry();
    this.firstLoadRetries = 0;
    super.stop();
  }

  private scheduleFirstLoadRetry(): void {
    if (this.data !== null || this.firstLoadRetryTimer) return;
    const pause =
      FIRST_LOAD_RETRY_MS[Math.min(this.firstLoadRetries, FIRST_LOAD_RETRY_MS.length - 1)];
    this.firstLoadRetries += 1;
    this.firstLoadRetryTimer = setTimeout(() => {
      this.firstLoadRetryTimer = null;
      void this.refresh();
    }, pause);
  }

  private clearFirstLoadRetry(): void {
    if (this.firstLoadRetryTimer) clearTimeout(this.firstLoadRetryTimer);
    this.firstLoadRetryTimer = null;
  }

  private debouncedRefresh(): void {
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refresh();
    }, 300);
  }

  setPinnedProject(projectId: string, pinned: boolean): void {
    this.updateData((current) => {
      const pinnedProjectIds = new Set(current.pinnedProjectIds);
      if (pinned) pinnedProjectIds.add(projectId);
      else pinnedProjectIds.delete(projectId);
      return { ...current, pinnedProjectIds: [...pinnedProjectIds] };
    });
  }

  protected async fetchData(gw: GatewayClient): Promise<ProjectsState> {
    const res = await gw.request("project.list", {});
    if (!res.ok || !res.payload) throw new Error(res.error?.message ?? "project.list failed");
    const payload = res.payload as {
      projects?: ProjectWire[];
      pinnedProjectIds?: unknown[];
      maxProjectDepth?: unknown;
    };
    return {
      projects: (payload.projects ?? []).map(normalizeProject),
      pinnedProjectIds: [...new Set(
        (payload.pinnedProjectIds ?? [])
          .filter((projectId): projectId is string => typeof projectId === "string"),
      )],
      maxProjectDepth: parseMaxProjectDepth(payload.maxProjectDepth),
    };
  }

  protected eventNames(): string[] { return []; }
  protected applyEvent(): ProjectsState | null { return null; }
}

async function projectRequest<T>(gw: GatewayClient, method: string, params: Record<string, unknown>): Promise<T> {
  const res = await gw.request(method, params);
  if (!res.ok || !res.payload) {
    // A deliberate refusal (the project tree's, `project_not_found`) rides the
    // payload as `{ error, message }`, and its message is the sentence to show.
    const refusal = !res.ok && res.payload && typeof res.payload === "object"
      ? (res.payload as { message?: unknown }).message
      : undefined;
    throw new Error(typeof refusal === "string" && refusal ? refusal : res.error?.message ?? `${method} failed`);
  }
  return res.payload as T;
}

export async function getProject(gw: GatewayClient, projectId: string): Promise<Project> {
  return normalizeProject(
    (await projectRequest<{ project: ProjectWire }>(gw, "project.get", { projectId })).project,
  );
}

export async function createProject(gw: GatewayClient, input: CreateProjectInput): Promise<Project> {
  return normalizeProject(
    (await projectRequest<{ project: ProjectWire }>(gw, "project.create", { ...input })).project,
  );
}

export async function createProjectSetup(
  gw: GatewayClient,
  input: CreateProjectInput,
): Promise<ProjectSetupResult> {
  const result = await projectRequest<{
    project: ProjectWire;
    defaultWorkspace: ProjectSetupWorkspace;
    workspaceCreated: boolean;
    created: true;
  }>(gw, "project.setup.create", { ...input });
  return {
    ...result,
    project: normalizeProject(result.project),
  };
}

export async function updateProject(
  gw: GatewayClient,
  projectId: string,
  input: {
    name?: string;
    description?: string;
    avatar?: Exclude<ProjectAvatar, { kind: "image" }>;
    /** A project id to move the project (and its sub-projects) under; null is the top level. */
    parentId?: string | null;
  },
): Promise<Project> {
  return normalizeProject(
    (await projectRequest<{ project: ProjectWire }>(gw, "project.update", { projectId, ...input })).project,
  );
}

export async function setProjectPinned(
  gw: GatewayClient,
  projectId: string,
  pinned: boolean,
): Promise<void> {
  await projectRequest<{ ok: true }>(gw, "project.pin.set", { projectId, pinned });
}

export async function setProjectAvatar(
  gw: GatewayClient,
  projectId: string,
  avatar: Exclude<ProjectAvatar, { kind: "image" }>,
): Promise<Project> {
  return normalizeProject((await projectRequest<{ project: ProjectWire }>(
    gw, "project.avatar.set", { projectId, avatar },
  )).project);
}

function projectAvatarErrorMessage(error: string | undefined): string {
  const trimmed = error?.trim() ?? "";
  if (!trimmed) return "The project image could not be saved.";
  if (
    trimmed === "project_avatar_must_be_webp"
    || trimmed === "invalid_project_avatar_image"
    || trimmed === "project_avatar_too_large"
  ) {
    return "The picture must be a PNG, JPEG or WebP image of at most 2 MB.";
  }
  if (trimmed === "project_not_found") {
    return "That project could not be found.";
  }
  if (/^[a-z0-9_]+$/.test(trimmed)) {
    return "The project image could not be saved.";
  }
  return trimmed;
}

export async function uploadProjectAvatar(
  gw: GatewayClient,
  projectId: string,
  image: Blob,
): Promise<Project> {
  const sent = await preparePictureBlob(image);
  const base = gw.httpBaseUrl;
  const token = gw.token;
  if (!base || !token) throw new Error("Not connected to the runtime. Try again in a moment.");
  const url = new URL(
    `/__avatars__/projects/${encodeURIComponent(projectId)}.webp`,
    base,
  );
  const response = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": sent.type,
    },
    body: sent,
  });
  const payload = await response.json().catch(() => null) as
    | { project?: Project; error?: string }
    | null;
  if (!response.ok || !payload?.project) {
    throw new Error(projectAvatarErrorMessage(payload?.error));
  }
  return normalizeProject(payload.project);
}

export async function searchProjectAvatarIcons(
  gw: GatewayClient,
  query: string,
): Promise<Array<{ name: string; label: string }>> {
  return (await projectRequest<{ icons: Array<{ name: string; label: string }> }>(
    gw,
    "project.avatar.icons.search",
    { query },
  )).icons;
}

export async function deleteProject(gw: GatewayClient, projectId: string): Promise<void> {
  await projectRequest<{ ok: true }>(gw, "project.delete", { projectId });
}

export async function linkEntity(gw: GatewayClient, projectId: string, entityType: ProjectEntityType, entityId: string): Promise<void> {
  await projectRequest<{ ok: true }>(gw, "project.link", { projectId, entityType, entityId });
}

export async function unlinkEntity(gw: GatewayClient, projectId: string, entityType: ProjectEntityType, entityId: string): Promise<void> {
  await projectRequest<{ ok: true }>(gw, "project.unlink", { projectId, entityType, entityId });
}

export async function listProjectLinks(gw: GatewayClient, projectId: string, entityType?: ProjectEntityType): Promise<ProjectLink[]> {
  return (await projectRequest<{ links: ProjectLink[] }>(gw, "project.links.list", { projectId, entityType })).links;
}

export async function listProjectMemberIds(
  gw: GatewayClient,
  projectId: string,
  entityType: ProjectEntityType,
): Promise<{ entityIds: string[]; linkedEntityIds: string[] }> {
  return projectRequest<{ entityIds: string[]; linkedEntityIds: string[] }>(
    gw,
    "project.members.list",
    { projectId, entityType },
  );
}

export async function getEntityProjectIds(
  gw: GatewayClient,
  entityType: ProjectEntityType,
  entityId: string,
): Promise<string[]> {
  return (await projectRequest<{ projectIds: string[] }>(
    gw,
    "project.membership.get",
    { entityType, entityId },
  )).projectIds;
}

/**
 * Every project an agent's chats are in or can be filed in: those it is a member of, those its chats are in, and those
 * its channels, phone lines, scheduled jobs and webhooks file chats in. The runtime answers with an error when any of it can't be read, never a shorter list.
 */
export async function getAgentChatProjectIds(gw: GatewayClient, agentId: string): Promise<string[]> {
  return (await projectRequest<{ projectIds: string[] }>(gw, "project.chatProjects.get", { agentId })).projectIds;
}

export async function registerProjectEntityCreated(
  gw: GatewayClient,
  entityType: ProjectEntityType,
  entityId: string,
  projectIds?: string[],
): Promise<void> {
  await projectRequest<{ ok: true }>(gw, "project.entity.created", {
    entityType,
    entityId,
    projectIds,
  });
}

export async function registerProjectEntityDeleted(
  gw: GatewayClient,
  entityType: ProjectEntityType,
  entityId: string,
): Promise<void> {
  await projectRequest<{ ok: true }>(gw, "project.entity.deleted", { entityType, entityId });
}

export async function reconcileProjectEntities(
  gw: GatewayClient,
  entityType: ProjectEntityType,
  entityIds: string[],
): Promise<void> {
  await projectRequest<{ ok: true }>(gw, "project.entities.reconcile", { entityType, entityIds });
}

export async function stampSessionProject(gw: GatewayClient, sessionKey: string, projectId: string): Promise<void> {
  await projectRequest<{ ok: true }>(gw, "session_index.setProject", { sessionKey, projectId });
}

export async function assignInitialSessionProject(
  gw: GatewayClient,
  sessionKey: string,
  projectId: string,
): Promise<void> {
  await projectRequest<{ ok: true }>(gw, "session_index.assignInitial", {
    sessionKey,
    projectId,
  });
}
