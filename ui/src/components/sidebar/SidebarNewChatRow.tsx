import { Plus } from "lucide-react";
import { NavLink, useLocation } from "react-router-dom";
import { COLUMN_ICON, COLUMN_ICON_STROKE, COLUMN_INACTIVE, COLUMN_LEAF_ACTIVE, COLUMN_ROW } from "@/components/nav/NavMenu";
import { useProject } from "@/contexts/ProjectContext";
import { useSession } from "@/contexts/SessionContext";
import { NEW_CHAT_PROJECT_ROUTE } from "@/lib/project-routes";
import { clearSidebarChatContextHandoff } from "@/lib/sidebar-navigation";
import { isNewChatPath } from "./nav-items";
import type { SidebarNavigation } from "./useSidebarNavigation";

export interface SidebarNewChatRowProps {
  scopedAgentId: string | null;
  scopedAgentName: string | null;
  collapseMenus: () => void;
  handleSidebarRouteClick: SidebarNavigation["handleSidebarRouteClick"];
}

/**
 * Pinned "New chat" row in Compact Sidebar: sits above the scroller so it stays at the top of the sidebar no matter
 * how far the list below is scrolled, and shares the nav row geometry (COLUMN_ROW). Opens a fresh chat for the scoped
 * agent, bare "/" for main, or the project chooser under All projects.
 */
export function SidebarNewChatRow({ scopedAgentId, scopedAgentName, collapseMenus, handleSidebarRouteClick }: SidebarNewChatRowProps) {
  const location = useLocation();
  const { resetChat } = useSession();
  const { enabled: projectsEnabled, allProjects } = useProject();
  const newChatNeedsProject = projectsEnabled && allProjects;
  // "New chat" lights up only when the chat surface shows a blank chat; an
  // open session highlights its own row in the recent list instead.
  const isNewChatActive = isNewChatPath(location.pathname);
  const newChatAgentName = newChatNeedsProject ? null : scopedAgentName;
  const newChatCurrent = newChatNeedsProject ? location.pathname === NEW_CHAT_PROJECT_ROUTE : isNewChatActive;
  return (
    <div data-sidebar-new-chat-row className="shrink-0 px-2 pt-2">
      <NavLink
        to={newChatNeedsProject ? NEW_CHAT_PROJECT_ROUTE : "/"}
        data-sidebar-navigation-row
        data-sidebar-navigation-current={newChatCurrent ? "true" : undefined}
        onClick={(event) => newChatNeedsProject
          ? handleSidebarRouteClick(event, NEW_CHAT_PROJECT_ROUTE, "page", collapseMenus)
          : handleSidebarRouteClick(
            event,
            scopedAgentId ? `/chat/${scopedAgentId}` : "/",
            "chat",
            () => {
              // A new chat has no usage coming, so clear any previous conversation's handoff gauge.
              clearSidebarChatContextHandoff();
              resetChat(scopedAgentId ?? undefined);
              collapseMenus();
            },
          )}
        className={`${COLUMN_ROW} ${newChatCurrent ? COLUMN_LEAF_ACTIVE : COLUMN_INACTIVE}`}
        title={newChatAgentName ? `New chat – ${newChatAgentName}` : undefined}
      >
        <Plus className={COLUMN_ICON} strokeWidth={COLUMN_ICON_STROKE} aria-hidden="true" />
        <span className="flex-1 min-w-0 truncate">
          New chat
          {newChatAgentName && (
            <span className="text-muted-foreground"> – {newChatAgentName}</span>
          )}
        </span>
      </NavLink>
    </div>
  );
}
