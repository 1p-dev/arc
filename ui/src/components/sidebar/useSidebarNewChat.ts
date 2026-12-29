import type { MouseEvent } from "react";
import { useProject } from "@/contexts/ProjectContext";
import { useSession } from "@/contexts/SessionContext";
import { NEW_CHAT_PROJECT_ROUTE } from "@/lib/project-routes";
import { clearSidebarChatContextHandoff } from "@/lib/sidebar-navigation";
import type { SidebarNavigation } from "./useSidebarNavigation";

export interface SidebarNewChatOptions {
  scopedAgentId: string | null;
  scopedAgentName: string | null;
  handleSidebarRouteClick: SidebarNavigation["handleSidebarRouteClick"];
}

/**
 * What New chat does: a fresh chat for the scoped agent, bare "/" for main. Under All projects it opens the project
 * chooser in the page instead, with no agent named: the chat takes the chosen project's.
 */
export function useSidebarNewChat({ scopedAgentId, scopedAgentName, handleSidebarRouteClick }: SidebarNewChatOptions) {
  const { resetChat } = useSession();
  const { enabled: projectsEnabled, allProjects } = useProject();
  // New chat stays under All projects too, where a chat still needs a project:
  // there it opens the page that asks which.
  const newChatNeedsProject = projectsEnabled && allProjects;
  const newChatAgentName = newChatNeedsProject ? null : scopedAgentName;
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => newChatNeedsProject
    ? handleSidebarRouteClick(event, NEW_CHAT_PROJECT_ROUTE, "page")
    : handleSidebarRouteClick(
      event,
      scopedAgentId ? `/chat/${scopedAgentId}` : "/",
      "chat",
      () => {
        // A new chat has no usage coming, so the gauge the navigation just
        // carried over would never be replaced -- it would sit there showing
        // the previous conversation's percentage.
        clearSidebarChatContextHandoff();
        resetChat(scopedAgentId ?? undefined);
      },
    );

  return {
    to: newChatNeedsProject ? NEW_CHAT_PROJECT_ROUTE : "/",
    title: newChatAgentName ? `New chat – ${newChatAgentName}` : "New chat",
    onClick,
  };
}
