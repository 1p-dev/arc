import type { GatewayClient } from "@/gateway/client";
import {
  bulkUpdateContextConnections,
  ContextConnectionsRequestError,
  type ContextConnectionsBulkUpdateRequest,
} from "@/gateway/contextConnectionsApi";
import type { JobSummary, NamedWorkspace } from "@/gateway/jobsApi";
import { listTeams } from "@/gateway/teamsApi";
import { isEntityInProject, readProjectMembership, type ProjectMembership } from "@/hooks/useProjectLinks";
import { memorySystemMatchesProject } from "@/lib/memory-scope";
import { projectResourceMatchesProject } from "@/lib/project-resource-scope";
import type { AgentEntry } from "@/monitors/agents";
import type { MemorySystemRow } from "@/monitors/memory-systems";
import { linkEntity, type Project, type ProjectEntityType } from "@/monitors/projects";

/**
 * Add existing, on a list's empty state in a project with none of its items
 * (operator, 2026-11-12): every item of the kind, in every project, read
 * without moving the project selector, and the chosen ones added to the
 * project on screen with the call the Project page makes for that kind.
 */

/** One row: the item, the projects it is in, and, when it cannot be added on its own, why. */
export type ExistingItem = {
  id: string;
  name: string;
  projectIds: string[];
  locked?: string;
};

/** What adding did: the runtime's first refusal when it refused any, in its own words. */
export type AddOutcome = { refused: string | null };

/** The runtime asks before this change: its sentences, and the same call confirmed. */
export class ConfirmationNeeded extends Error {
  constructor(
    readonly messages: string[],
    readonly confirm: () => Promise<AddOutcome>,
  ) {
    super(messages.join(" "));
    this.name = "ConfirmationNeeded";
  }
}

export type ExistingKind = {
  /** The read's key, so each kind is read afresh. */
  key: string;
  one: string;
  many: string;
  read: (gateway: GatewayClient, projects: readonly Project[]) => Promise<ExistingItem[]>;
  add: (gateway: GatewayClient, projectId: string, ids: readonly string[]) => Promise<AddOutcome>;
  /** What adding does that a person would not expect, said under the sheet's description. */
  note?: string;
};

/** Every project's members of one kind, each read as the list pages read the one on screen. */
async function membershipByProject(
  gateway: GatewayClient,
  entityType: ProjectEntityType,
  projects: readonly Project[],
): Promise<Map<string, ProjectMembership>> {
  const entries = await Promise.all(
    projects.map(async (project) => [project.id, await readProjectMembership(gateway, entityType, project.id)] as const),
  );
  return new Map(entries);
}

const projectsWhere = (projects: readonly Project[], inProject: (projectId: string) => boolean) =>
  projects.filter((project) => inProject(project.id)).map((project) => project.id);

/** The runtime's confirmations, answered as the Project page answers them (ProjectContextPanel.tsx). */
const PUBLIC_WRITE = "public_write_confirmation_required";
const SANDBOX = "sandbox_target_confirmation_required";

/** `context_connections.bulk_update` "ensure", the Project page's call for agents, Memory Spaces and Workspaces. */
async function connect(gateway: GatewayClient, request: ContextConnectionsBulkUpdateRequest): Promise<AddOutcome> {
  try {
    const result = await bulkUpdateContextConnections(gateway, request);
    const failed = result.results.find((item) => item.status === "failed");
    return { refused: result.ok && !failed ? null : failed?.message || "The project change failed." };
  } catch (cause) {
    if (!(cause instanceof ContextConnectionsRequestError)) throw cause;
    const asks = cause.issues.filter((issue) => issue.code === PUBLIC_WRITE || issue.code === SANDBOX);
    if (asks.length > 0) {
      const confirmed: ContextConnectionsBulkUpdateRequest = {
        ...request,
        ...(asks.some((issue) => issue.code === PUBLIC_WRITE) ? { confirmPublicWrite: true } : {}),
        ...(asks.some((issue) => issue.code === SANDBOX) ? { confirmSandboxTargets: true } : {}),
      };
      throw new ConfirmationNeeded(asks.map((issue) => issue.message), () => connect(gateway, confirmed));
    }
    // A refusal (a customer-facing agent, say) in the runtime's own sentence.
    return { refused: cause.issues[0]?.message || cause.message };
  }
}

/** `project.link`, the Project page's call for teams and jobs. */
async function link(gateway: GatewayClient, entityType: ProjectEntityType, projectId: string, ids: readonly string[]): Promise<AddOutcome> {
  const results = await Promise.allSettled(ids.map((id) => linkEntity(gateway, projectId, entityType, id)));
  const refused = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
  return { refused: refused ? (refused.reason instanceof Error ? refused.reason.message : "The project change failed.") : null };
}

export function agentsKind(agents: readonly AgentEntry[]): ExistingKind {
  return {
    key: "agents",
    one: "agent",
    many: "agents",
    read: async (gateway, projects) => {
      const membership = await membershipByProject(gateway, "agent", projects);
      return agents.map((agent) => ({
        id: agent.id,
        name: agent.name || agent.id,
        projectIds: projectsWhere(projects, (projectId) => isEntityInProject(membership.get(projectId) ?? null, agent.id, projectId)),
      }));
    },
    add: (gateway, projectId, ids) => connect(gateway, { project: projectId, agentIds: [...ids], membershipAction: "ensure" }),
    note: "An agent comes with its main Memory Space and its own Workspace.",
  };
}

/** An agent's own Memory Space or Workspace is in the projects its agent is in, and moves with it. */
const FOLLOWS_AGENT = "Follows its agent";

export function memorySpacesKind(systems: readonly MemorySystemRow[]): ExistingKind {
  return {
    key: "memory-spaces",
    one: "Memory Space",
    many: "Memory Spaces",
    read: async (gateway, projects) => {
      const [memory, agents] = await Promise.all([
        membershipByProject(gateway, "memory", projects),
        membershipByProject(gateway, "agent", projects),
      ]);
      return systems.map((system) => ({
        id: system.slug,
        name: system.title || system.slug,
        projectIds: projectsWhere(projects, (projectId) =>
          memorySystemMatchesProject(system, memory.get(projectId) ?? null, agents.get(projectId) ?? null, projectId)),
        ...(system.space_kind === "agent" ? { locked: FOLLOWS_AGENT } : {}),
      }));
    },
    // "Use", what the Project page offers first; Manage is set there or on the Memory Space's Projects tab.
    add: (gateway, projectId, ids) =>
      connect(gateway, { project: projectId, memoryIds: [...ids], membershipAction: "ensure", linkPolicy: "use" }),
  };
}

export function workspacesKind(workspaces: readonly NamedWorkspace[]): ExistingKind {
  return {
    key: "workspaces",
    one: "Workspace",
    many: "Workspaces",
    read: async (gateway, projects) => {
      const [workspace, agents] = await Promise.all([
        membershipByProject(gateway, "workspace", projects),
        membershipByProject(gateway, "agent", projects),
      ]);
      return workspaces.map((item) => {
        const ownerAgentId = item.kind === "agent" ? item.agentId ?? null : null;
        return {
          id: item.id,
          name: item.name || item.id,
          projectIds: projectsWhere(projects, (projectId) => projectResourceMatchesProject({
            resourceId: item.id,
            resourceMembership: workspace.get(projectId) ?? null,
            ownerAgentId,
            agentMembership: agents.get(projectId) ?? null,
            projectId,
            global: Boolean(item.globalAccess),
          })),
          ...(ownerAgentId ? { locked: FOLLOWS_AGENT } : {}),
        };
      });
    },
    add: (gateway, projectId, ids) =>
      connect(gateway, { project: projectId, workspaceIds: [...ids], membershipAction: "ensure", linkPolicy: "use" }),
  };
}

export function jobsKind(listJobs: () => Promise<JobSummary[]>): ExistingKind {
  return {
    key: "jobs",
    one: "job",
    many: "jobs",
    read: async (gateway, projects) => {
      const [jobs, membership] = await Promise.all([listJobs(), membershipByProject(gateway, "job", projects)]);
      return jobs.map((job) => ({
        id: job.id,
        name: job.title || job.id,
        projectIds: projectsWhere(projects, (projectId) => isEntityInProject(membership.get(projectId) ?? null, job.id, projectId)),
      }));
    },
    add: (gateway, projectId, ids) => link(gateway, "job", projectId, ids),
    note: "A job is in one project: adding one here moves it from the project it is in.",
  };
}

export const teamsKind: ExistingKind = {
  key: "teams",
  one: "team",
  many: "teams",
  // `teams.list` naming no project answers every team with its projects.
  read: async (gateway) => (await listTeams(gateway)).map((team) => ({ id: team.id, name: team.name, projectIds: team.projectIds })),
  add: (gateway, projectId, ids) => link(gateway, "team", projectId, ids),
};
