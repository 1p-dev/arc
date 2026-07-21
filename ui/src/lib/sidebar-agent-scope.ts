const SIDEBAR_AGENT_SELECTIONS_KEY = "aa:sidebarAgentSelections";

export function readSidebarAgentSelection(projectId: string): string | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(SIDEBAR_AGENT_SELECTIONS_KEY) ?? "{}") as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(parsed, projectId)) return "main";
    const stored = parsed[projectId];
    if (stored === null) return null;
    return typeof stored === "string" ? stored : "main";
  } catch {
    return "main";
  }
}

export function writeSidebarAgentSelection(projectId: string, agentId: string | null): void {
  try {
    const parsed = JSON.parse(localStorage.getItem(SIDEBAR_AGENT_SELECTIONS_KEY) ?? "{}") as Record<string, unknown>;
    parsed[projectId] = agentId;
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

export type SidebarAgentScope = {
  agentId: string | null;
  ready: boolean;
};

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
  if (!selectedAgentId) return { agentId: null, ready: true };
  if (!agents.some((agent) => agent.id === selectedAgentId)) {
    return { agentId: null, ready: false };
  }
  return { agentId: selectedAgentId, ready: true };
}

/**
 * Agent-detail and new-chat routes are immediate sidebar-scope intent. The
 * route is available before their lazy page can publish into SessionContext,
 * so prefer it during that cold-start gap.
 */
export function sidebarAgentIdForPath(
  pathname: string,
  selectedAgentId: string | null | undefined,
): string | null {
  const agentPageMatch = /^\/agents\/([^/]+)(?:\/|$)/.exec(pathname);
  const newChatMatch = /^\/chat\/([^/]+)\/?$/.exec(pathname);
  const encodedAgentId = agentPageMatch?.[1] ?? newChatMatch?.[1];
  if (!encodedAgentId) return selectedAgentId ?? null;

  try {
    return decodeURIComponent(encodedAgentId) || selectedAgentId || null;
  } catch {
    return selectedAgentId ?? null;
  }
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
  if (!sessionMatch) return sidebarAgentIdForPath(pathname, storedAgentId);
  try {
    return decodeURIComponent(sessionMatch[1]) || storedAgentId;
  } catch {
    return storedAgentId;
  }
}

/** Return the matching agent-detail URL when its sidebar selection changes. */
export function agentPagePathForSelection(pathname: string, agentId: string | null): string | null {
  const match = /^\/agents\/[^/]+(\/.*)?$/.exec(pathname);
  if (!match) return null;
  if (!agentId) return "/agents";
  return `/agents/${encodeURIComponent(agentId)}${match[1] ?? ""}`;
}

/** Canonical new-chat URL for the shared agent selector. */
export function newChatPathForSelection(agentId: string): string {
  return agentId === "main" ? "/chat" : `/chat/${encodeURIComponent(agentId)}`;
}
