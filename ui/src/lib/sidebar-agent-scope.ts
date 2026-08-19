import {
  canBrowseAgentSessions,
  canChatWithAgent,
} from "@/lib/agent-detail-policy";

const SIDEBAR_AGENT_SELECTIONS_KEY = "aa:sidebarAgentSelections";

export const ALL_PROJECTS_SIDEBAR_AGENT_SCOPE_KEY = "__all_projects__";

const ALL_AGENTS_PATH_SEGMENT = "all";

/**
 * `/agents/<segment>` paths that the router resolves to a page rather than to
 * an agent. App.tsx declares each of them before the `/agents/:name/*` splat
 * (see pages/agents/agents-routes.ts). Reading an agent id out of one scopes
 * the sidebar to an agent that cannot exist, and the readiness gate then holds
 * the chat list empty for as long as the operator stays on the page. Add any
 * new reserved page here at the same time as its route.
 */
const RESERVED_AGENT_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  ALL_AGENTS_PATH_SEGMENT,
  "tag",
]);

/** Keep invalid values out while allowing read-only transcript scopes. */
export function normaliseSidebarAgentSelection(
  agentId: string | null | undefined,
): string | null {
  if (agentId == null) return null;
  return canBrowseAgentSessions(agentId) ? agentId : "main";
}

export function readSidebarAgentSelection(projectId: string): string | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(SIDEBAR_AGENT_SELECTIONS_KEY) ?? "{}") as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(parsed, projectId)) return "main";
    const stored = parsed[projectId];
    if (stored === null) return null;
    return typeof stored === "string" ? normaliseSidebarAgentSelection(stored) : "main";
  } catch {
    return "main";
  }
}

export function writeSidebarAgentSelection(projectId: string, agentId: string | null): void {
  try {
    const parsed = JSON.parse(localStorage.getItem(SIDEBAR_AGENT_SELECTIONS_KEY) ?? "{}") as Record<string, unknown>;
    parsed[projectId] = normaliseSidebarAgentSelection(agentId);
    localStorage.setItem(SIDEBAR_AGENT_SELECTIONS_KEY, JSON.stringify(parsed));
  } catch {
    // Storage can be unavailable in private/restricted browser contexts.
  }
}

export function resolveSidebarAgentId(
  agents: readonly { id: string }[],
  selectedAgentId: string | null | undefined,
  ready: boolean,
): string | null {
  return resolveSidebarAgentScope(agents, selectedAgentId, ready).agentId;
}

/**
 * A newly opened chat updates a specific sidebar scope once. The intentional
 * all-agents scope remains global and is never replaced implicitly.
 */
export function sidebarAgentSelectionAfterChatOpen(
  selectedAgentId: string | null,
  openedAgentId: string,
): string | null {
  if (selectedAgentId === null) return null;
  return normaliseSidebarAgentSelection(openedAgentId);
}

export type SidebarAgentScope = {
  agentId: string | null;
  ready: boolean;
};

export function resolveSidebarAgentRoster<T>(
  allAgents: T[],
  projectAgents: T[],
  options: {
    projectsEnabled: boolean;
    allProjects: boolean;
    projectScopeReady: boolean;
    agentsLoading: boolean;
    projectAgentsReady: boolean;
  },
): { agents: T[]; ready: boolean } {
  const concreteProject = options.projectsEnabled && !options.allProjects;
  return {
    agents: concreteProject ? projectAgents : allAgents,
    ready: options.projectScopeReady
      && !options.agentsLoading
      && (!concreteProject || options.projectAgentsReady),
  };
}

/**
 * Keep an unresolved agent selection distinct from the intentional all-agent
 * scope. Callers must not fetch or display cached chats until ready is true.
 */
export function resolveSidebarAgentScope(
  agents: readonly { id: string }[],
  selectedAgentId: string | null | undefined,
  agentsReady: boolean,
): SidebarAgentScope {
  if (!agentsReady) return { agentId: null, ready: false };
  const safeAgentId = normaliseSidebarAgentSelection(selectedAgentId);
  if (!safeAgentId) return { agentId: null, ready: true };
  if (!agents.some((agent) => agent.id === safeAgentId)) {
    return { agentId: null, ready: false };
  }
  return { agentId: safeAgentId, ready: true };
}

export type SidebarAgentRouteIntent =
  | { kind: "none" }
  | { kind: "all" }
  | { kind: "agent"; agentId: string };

const NO_ROUTE_INTENT: SidebarAgentRouteIntent = { kind: "none" };
const ALL_AGENTS_ROUTE_INTENT: SidebarAgentRouteIntent = { kind: "all" };

/**
 * What a route says about the sidebar scope. Agent-detail and new-chat routes
 * are immediate intent: the route is available before their lazy page can
 * publish into SessionContext, so prefer it during that cold-start gap.
 *
 * Keep "this route has no opinion" distinct from "this route means every
 * agent". A caller that falls back to the persisted selection cannot tell them
 * apart from a bare null, and conflating them either strands the chat list or
 * quietly overrides the operator's scope. A policy-rejected or undecodable id
 * yields no opinion, so the persisted selection stands.
 */
export function sidebarAgentRouteIntent(pathname: string): SidebarAgentRouteIntent {
  const agentPageMatch = /^\/agents\/([^/]+)(?:\/|$)/.exec(pathname);
  const newChatMatch = /^\/chat\/([^/]+)\/?$/.exec(pathname);
  const encodedAgentId = agentPageMatch?.[1] ?? newChatMatch?.[1];
  if (!encodedAgentId) return NO_ROUTE_INTENT;
  if (agentPageMatch && RESERVED_AGENT_PATH_SEGMENTS.has(encodedAgentId)) {
    return encodedAgentId === ALL_AGENTS_PATH_SEGMENT ? ALL_AGENTS_ROUTE_INTENT : NO_ROUTE_INTENT;
  }

  try {
    const routeAgentId = decodeURIComponent(encodedAgentId);
    const usable = agentPageMatch
      ? canBrowseAgentSessions(routeAgentId)
      : canChatWithAgent(routeAgentId);
    return usable ? { kind: "agent", agentId: routeAgentId } : NO_ROUTE_INTENT;
  } catch {
    return NO_ROUTE_INTENT;
  }
}

/**
 * The scope a route implies, falling back to the current selection when the
 * route has no opinion. The all-agents page is that scope itself, so it
 * resolves to the intentional null rather than to the fallback.
 */
export function sidebarAgentIdForPath(
  pathname: string,
  selectedAgentId: string | null | undefined,
): string | null {
  const intent = sidebarAgentRouteIntent(pathname);
  if (intent.kind === "agent") return intent.agentId;
  if (intent.kind === "all") return null;
  return normaliseSidebarAgentSelection(selectedAgentId);
}

/**
 * Seed the selector on a full reload. Existing chat routes may initialise the
 * selector from their session agent, but do not continuously own it after the
 * app mounts because the operator can still rescope the sidebar while reading.
 */
export function initialSidebarAgentIdForPath(
  pathname: string,
  storedAgentId: string | null,
): string | null {
  const sessionMatch = /^\/chat\/agent\/([^/]+)(?:\/|$)/.exec(pathname);
  if (!sessionMatch || storedAgentId === null) {
    return sidebarAgentIdForPath(pathname, storedAgentId);
  }
  try {
    const sessionAgentId = decodeURIComponent(sessionMatch[1]);
    return canBrowseAgentSessions(sessionAgentId)
      ? sessionAgentId
      : normaliseSidebarAgentSelection(storedAgentId);
  } catch {
    return normaliseSidebarAgentSelection(storedAgentId);
  }
}

/** Return the matching agent-detail URL when its sidebar selection changes. */
export function agentPagePathForSelection(pathname: string, agentId: string | null): string | null {
  const match = /^\/agents\/([^/]+)(\/.*)?$/.exec(pathname);
  if (!match) return null;
  // A reserved page is nobody's detail page. Scoping to all agents leaves the
  // operator on it, and scoping to one agent drops its subpath, because a tag
  // filter is not an agent subtab.
  if (RESERVED_AGENT_PATH_SEGMENTS.has(match[1])) {
    return agentId ? `/agents/${encodeURIComponent(agentId)}` : null;
  }
  if (!agentId) return "/agents";
  return `/agents/${encodeURIComponent(agentId)}${match[2] ?? ""}`;
}

/** Canonical new-chat URL for the shared agent selector. */
export function newChatPathForSelection(agentId: string | null): string {
  if (agentId === null) return "/chat";
  const safeAgentId = canChatWithAgent(agentId) ? agentId : "main";
  return safeAgentId === "main" ? "/chat" : `/chat/${encodeURIComponent(safeAgentId)}`;
}
