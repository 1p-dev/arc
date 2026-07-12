import type { GatewayClient } from "../gateway/client";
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
  | "contact_list";

export interface ProjectCounts {
  agent: number;
  workspace: number;
  memory: number;
  job: number;
  flow: number;
  scheduled_task: number;
  contact_list: number;
}

export interface Project {
  id: string;
  name: string;
  description: string | null;
  createdAt: string;
  updatedAt: string;
  counts: ProjectCounts;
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
}

export class ProjectsMonitor extends ResourceMonitor<ProjectsState> {
  private orchestrationUnsub: (() => void) | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;

  override start(gateway: GatewayClient): void {
    super.start(gateway);
    this.orchestrationUnsub?.();
    this.orchestrationUnsub = gateway.on("projects.updated", () => this.debouncedRefresh());
  }

  override stop(): void {
    this.orchestrationUnsub?.();
    this.orchestrationUnsub = null;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    super.stop();
  }

  private debouncedRefresh(): void {
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refresh();
    }, 300);
  }

  protected async fetchData(gw: GatewayClient): Promise<ProjectsState> {
    const res = await gw.request("project.list", {});
    if (!res.ok || !res.payload) throw new Error(res.error?.message ?? "project.list failed");
    return { projects: (res.payload as { projects?: Project[] }).projects ?? [] };
  }

  protected eventNames(): string[] { return []; }
  protected applyEvent(): ProjectsState | null { return null; }
}

async function projectRequest<T>(gw: GatewayClient, method: string, params: Record<string, unknown>): Promise<T> {
  const res = await gw.request(method, params);
  if (!res.ok || !res.payload) throw new Error(res.error?.message ?? `${method} failed`);
  return res.payload as T;
}

export async function getProject(gw: GatewayClient, projectId: string): Promise<Project> {
  return (await projectRequest<{ project: Project }>(gw, "project.get", { projectId })).project;
}

export async function createProject(gw: GatewayClient, input: { name: string; description?: string }): Promise<Project> {
  return (await projectRequest<{ project: Project }>(gw, "project.create", input)).project;
}

export async function updateProject(gw: GatewayClient, projectId: string, input: { name?: string; description?: string }): Promise<Project> {
  return (await projectRequest<{ project: Project }>(gw, "project.update", { projectId, ...input })).project;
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

export async function bulkProjectLinks(gw: GatewayClient, entityType: ProjectEntityType): Promise<Record<string, string[]>> {
  return (await projectRequest<{ links: Record<string, string[]> }>(gw, "project.links.bulk", { entityType })).links;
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
