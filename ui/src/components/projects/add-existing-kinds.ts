import type { JobSummary, ListJobsResult, NamedWorkspace } from "@/gateway/jobsApi";
import { listTeams } from "@/gateway/teamsApi";
import { isEntityInProject } from "@/hooks/useProjectLinks";
import { memorySystemMatchesProject } from "@/lib/memory-scope";
import { projectResourceMatchesProject } from "@/lib/project-resource-scope";
import type { AgentEntry } from "@/monitors/agents";
import type { MemorySystemRow } from "@/monitors/memory-systems";
import { linkEntity } from "@/monitors/projects";
import { connect, link, membershipByProject, projectsWhere, type ExistingKind } from "./add-existing";

/**
 * Add existing's kinds: for each, how every item is read with its projects
 * and how the chosen ones are added. The reads take what the page already
 * lists and each project's members from `project.members.list`, judged with
 * the page's own rule, so no read names a project to scope by.
 */

const NAMES = new Intl.ListFormat("en-GB", { type: "conjunction" });

export function agentsKind(agents: readonly AgentEntry[]): ExistingKind {
  return {
    key: "agents",
    one: "agent",
    many: "agents",
    read: async (gateway, projects, context) => {
      const { byProject, unread } = await membershipByProject(gateway, "agent", projects, context);
      return {
        unread,
        items: agents.map((agent) => ({
          id: agent.id,
          name: agent.name || agent.id,
          projectIds: projectsWhere(projects, byProject, (projectId) => isEntityInProject(byProject.get(projectId) ?? null, agent.id, projectId)),
        })),
      };
    },
    add: (gateway, projectId, items) => {
      const ids = items.map((item) => item.id);
      return connect(gateway, { project: projectId, agentIds: ids, membershipAction: "ensure" }, ids);
    },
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
    read: async (gateway, projects, context) => {
      const [memory, agents] = await Promise.all([
        membershipByProject(gateway, "memory", projects, context),
        membershipByProject(gateway, "agent", projects, context),
      ]);
      const read = new Map([...memory.byProject].filter(([id]) => agents.byProject.has(id)));
      return {
        unread: [...new Set([...memory.unread, ...agents.unread])],
        items: systems.map((system) => ({
          // A project link names a memory space by its registry id, its memory_id.
          id: system.memory_id,
          name: system.title || system.slug,
          projectIds: projectsWhere(projects, read, (projectId) =>
            memorySystemMatchesProject(system, memory.byProject.get(projectId) ?? null, agents.byProject.get(projectId) ?? null, projectId)),
          ...(system.space_kind === "agent" ? { locked: FOLLOWS_AGENT } : {}),
        })),
      };
    },
    // "Use", what the Project page offers first; Manage is set there or on the Memory Space's Projects tab.
    add: (gateway, projectId, items) => {
      const ids = items.map((item) => item.id);
      return connect(gateway, { project: projectId, memoryIds: ids, membershipAction: "ensure", linkPolicy: "use" }, ids);
    },
  };
}

export function workspacesKind(workspaces: readonly NamedWorkspace[]): ExistingKind {
  return {
    key: "workspaces",
    one: "Workspace",
    many: "Workspaces",
    read: async (gateway, projects, context) => {
      const [workspace, agents] = await Promise.all([
        membershipByProject(gateway, "workspace", projects, context),
        membershipByProject(gateway, "agent", projects, context),
      ]);
      const read = new Map([...workspace.byProject].filter(([id]) => agents.byProject.has(id)));
      return {
        unread: [...new Set([...workspace.unread, ...agents.unread])],
        items: workspaces.map((item) => {
          const ownerAgentId = item.kind === "agent" ? item.agentId ?? null : null;
          return {
            id: item.id,
            name: item.name || item.id,
            projectIds: projectsWhere(projects, read, (projectId) => projectResourceMatchesProject({
              resourceId: item.id,
              resourceMembership: workspace.byProject.get(projectId) ?? null,
              ownerAgentId,
              agentMembership: agents.byProject.get(projectId) ?? null,
              projectId,
              global: Boolean(item.globalAccess),
            })),
            ...(ownerAgentId ? { locked: FOLLOWS_AGENT } : {}),
          };
        }),
      };
    },
    add: (gateway, projectId, items) => {
      const ids = items.map((item) => item.id);
      return connect(gateway, { project: projectId, workspaceIds: ids, membershipAction: "ensure", linkPolicy: "use" }, ids);
    },
  };
}

/** The newest jobs `job.list` answers in one read, as the Project page's Jobs section reads them. */
export const JOBS_READ_LIMIT = 1000;

/**
 * Jobs, read with `job.list` (the newest 1,000, searched by the runtime). A
 * job is in one project, so adding moves it: the sheet asks first, naming the
 * projects the jobs leave, and the change can be undone by linking each back.
 */
export function jobsKind(listJobs: (search: string) => Promise<Pick<ListJobsResult, "jobs" | "total">>): ExistingKind {
  return {
    key: "jobs",
    one: "job",
    many: "jobs",
    serverSearch: true,
    read: async (gateway, projects, context) => {
      const [page, membership] = await Promise.all([listJobs(context.search), membershipByProject(gateway, "job", projects, context)]);
      return {
        unread: membership.unread,
        total: page.total,
        items: page.jobs.map((job: JobSummary) => ({
          id: job.id,
          name: job.title || job.id,
          projectIds: projectsWhere(projects, membership.byProject, (projectId) =>
            isEntityInProject(membership.byProject.get(projectId) ?? null, job.id, projectId)),
        })),
      };
    },
    ask: (items, projectName, here) => {
      // A job whose project could not be read is moving too, from a project the sheet cannot name.
      const moving = items.filter((item) => item.projectIds.length === 0 || item.projectIds.some((id) => id !== here));
      if (moving.length === 0) return null;
      return {
        title: `Move ${moving.length === 1 ? "this job" : `${moving.length} jobs`} to ${projectName(here)}?`,
        messages: moving.map((item) => {
          const from = item.projectIds.filter((id) => id !== here).map(projectName);
          return `${item.name} leaves ${from.length > 0 ? NAMES.format(from) : "the project it is in"}.`;
        }),
        confirmLabel: moving.length === 1 ? "Move job" : "Move jobs",
      };
    },
    add: async (gateway, projectId, items) => {
      const outcome = await link(gateway, "job", projectId, items.map((item) => item.id));
      const moved = items.filter((item) => outcome.added.includes(item.id) && item.projectIds.some((id) => id !== projectId));
      return moved.length === 0 ? outcome : {
        ...outcome,
        // Back to where each was: a job is in one project, so linking it there takes it from here.
        undo: async () => {
          await Promise.all(moved.map((item) => {
            const previous = item.projectIds.find((id) => id !== projectId);
            return previous ? linkEntity(gateway, previous, "job", item.id) : Promise.resolve();
          }));
        },
      };
    },
    note: "A job is in one project: adding one here moves it from the project it is in.",
  };
}

export const teamsKind: ExistingKind = {
  key: "teams",
  one: "team",
  many: "teams",
  // `teams.list` naming no project answers every team with its projects.
  read: async (gateway) => ({
    unread: [],
    items: (await listTeams(gateway)).map((team) => ({ id: team.id, name: team.name, projectIds: team.projectIds })),
  }),
  add: (gateway, projectId, items) => link(gateway, "team", projectId, items.map((item) => item.id)),
};
