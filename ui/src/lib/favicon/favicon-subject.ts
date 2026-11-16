import { acpHarnessAvatarUrl } from "@/lib/acp-harness";
import { isAdminPath } from "@/lib/admin-routes";
import { parseChatRoute, parseSidekickRoute } from "@/lib/chat-routes";
import { sidebarAgentRouteIntent } from "@/lib/sidebar-agent-scope";
import type { AgentEntry } from "@/monitors/agents";
import type { Project } from "@/monitors/projects";

/**
 * WHOSE FACE THE BROWSER TAB WEARS (Frank, 2026-11-15), first match wins:
 *
 * 1. a chat with an agent, or one of an agent's own pages (`/agents/<id>...`):
 *    that agent;
 * 2. otherwise, inside a project: the project, when it has an icon of its own;
 * 3. otherwise null, and the tab keeps the installation's icon from Branding.
 *
 * Admin is the installation's own area, so it is always 3. A project whose
 * avatar is still the default has no icon of its own (the sidebar draws a
 * stock folder, or Player One's mark for the Default Project), so it is 3 as
 * well: the installation's icon says more than a folder every project shares.
 */
export type FaviconAgent = Pick<AgentEntry, "id" | "name" | "identity">;
export type FaviconProject = Pick<Project, "id" | "name" | "avatar">;

export type FaviconSubject =
  | { kind: "agent"; agent: FaviconAgent }
  | { kind: "project"; project: FaviconProject };

export interface FaviconSubjectInput {
  pathname: string;
  agents: readonly FaviconAgent[];
  /** The current project, or null under All projects, with projects off, or before the list loads. */
  project: FaviconProject | null;
}

export function faviconSubject({ pathname, agents, project }: FaviconSubjectInput): FaviconSubject | null {
  if (isAdminPath(pathname)) return null;
  const agent = routeAgent(pathname, agents);
  if (agent) return { kind: "agent", agent };
  if (project && project.avatar.kind !== "default") return { kind: "project", project };
  return null;
}

/** The agent the route is about: a chat's, a new chat's, or an agent page's. */
function routeAgent(pathname: string, agents: readonly FaviconAgent[]): FaviconAgent | null {
  const agentId = routeAgentId(pathname);
  if (!agentId) return null;
  const agent = agents.find((entry) => entry.id === agentId);
  if (agent) return agent;
  // A coding harness's chat (`agent:claude:acp:...`) is nobody on the roster,
  // and the UI draws it with the harness's own mark.
  return acpHarnessAvatarUrl(agentId) ? { id: agentId } : null;
}

function routeAgentId(pathname: string): string | null {
  const chat = parseChatRoute(pathname);
  if (chat.kind === "session") return /^agent:([^:]+):/.exec(chat.sessionKey)?.[1] ?? null;
  if (chat.kind === "newChat" && chat.agentId) return chat.agentId;
  const sidekick = parseSidekickRoute(pathname);
  if (sidekick && "agentId" in sidekick) return sidekick.agentId;
  const intent = sidebarAgentRouteIntent(pathname);
  return intent.kind === "agent" ? intent.agentId : null;
}
