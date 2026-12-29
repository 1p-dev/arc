import { useMemo } from "react";
import { useLocation } from "react-router-dom";
import { useProject } from "@/contexts/ProjectContext";
import { useSession } from "@/contexts/SessionContext";
import { useProjectScopedAgentsState } from "@/hooks/useProjectLinks";
import { filterChatCapableAgents } from "@/lib/agent-detail-policy";
import { resolveSidebarAgentRoster, resolveSidebarAgentScope, sidebarAgentIdForPath } from "@/lib/sidebar-agent-scope";
import { resolveSidebarAllProjects, useSidebarProjectScope } from "@/lib/sidebar-project-scope";
import { useAgentsMonitor } from "@/monitors/hooks";

/** The agents the chat list can be set to, and the one it is set to (null for main, which stays unnamed). */
export function useSidebarScopedAgent() {
  const location = useLocation();
  const { selectedAgentId } = useSession();
  const { enabled: projectsEnabled, allProjects, ready: projectScopeReady } = useProject();
  const sidebarProjectScope = useSidebarProjectScope();
  const sidebarAllProjects = resolveSidebarAllProjects({
    projectsEnabled,
    contextAllProjects: allProjects,
    sidebarScopeMode: sidebarProjectScope,
  });
  // "New chat" composes for the scoped agent (set via the agent picker in the
  // chat list below); main is the default and stays undecorated. The name is
  // shown as a truncated suffix on the nav label.
  const { data: navAgentsData, loading: navAgentsLoading } = useAgentsMonitor();
  const allNavAgents = useMemo(() => navAgentsData?.agents ?? [], [navAgentsData?.agents]);
  const { agents: projectNavAgents, ready: projectNavAgentsReady } = useProjectScopedAgentsState(allNavAgents);
  const { agents: navAgents, ready: navAgentsReady } = resolveSidebarAgentRoster(
    allNavAgents,
    projectNavAgents,
    {
      projectsEnabled,
      allProjects: sidebarAllProjects,
      projectScopeReady,
      agentsLoading: navAgentsLoading,
      projectAgentsReady: projectNavAgentsReady,
    },
  );
  const chatNavAgents = useMemo(
    () => filterChatCapableAgents(navAgents),
    [navAgents],
  );
  const requestedAgentId = sidebarAgentIdForPath(location.pathname, selectedAgentId);
  const projectSelectedAgentId = resolveSidebarAgentScope(chatNavAgents, requestedAgentId, navAgentsReady).agentId;
  const scopedAgentId = projectSelectedAgentId && projectSelectedAgentId !== "main" ? projectSelectedAgentId : null;
  const scopedAgent = scopedAgentId ? chatNavAgents.find((a) => a.id === scopedAgentId) : undefined;
  const scopedAgentName = scopedAgentId ? (scopedAgent?.name || scopedAgentId) : null;

  return { navAgents, navAgentsReady, scopedAgentId, scopedAgentName };
}
