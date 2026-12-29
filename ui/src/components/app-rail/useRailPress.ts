import { useState, type MouseEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useInboxRowToList } from "@/components/inbox-unified/inbox-back";
import { useProject } from "@/contexts/ProjectContext";
import { useSession } from "@/contexts/SessionContext";
import { useOpenChat } from "@/hooks/useOpenChat";
import { requestChatProjectAdoption } from "@/lib/chat-project-adoption";
import { isNewChatPath, parseChatRoute } from "@/lib/chat-routes";
import { NEW_CHAT_PROJECT_ROUTE, PROJECT_DASHBOARD_ROUTE, shouldOpenProjectDashboardAfterSwitch } from "@/lib/project-routes";
import { agentPagePathForSelection, newChatPathForSelection, sidebarAgentRouteIntent } from "@/lib/sidebar-agent-scope";
import { writeSidebarProjectScope } from "@/lib/sidebar-project-scope";
import type { AppRailListed } from "./app-rail-entries";
import type { AppRailEntry, AppRailPage, AppRailPresentation } from "./app-rail-types";

export interface RailPressOptions {
  presentation: AppRailPresentation;
  /** The agent the chat list is set to, or null for main and for every agent. */
  scopedAgentId: string | null;
  onListed: (listed: AppRailListed) => void;
  /** Closes the drawer, or the list that floats. */
  onNavigate: () => void;
}

/**
 * What a press on each entry does. In the drawer, what only changes the list beside the rail leaves the page alone,
 * because the phone's Menu closes on every change of route.
 */
export function useRailPress({ presentation, scopedAgentId, onListed, onNavigate }: RailPressOptions) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { enabled, allProjects, scopeProjectId, setAllProjects, setSelectedProjectId } = useProject();
  const { clearSession, resetChat, setSelectedAgentId } = useSession();
  const openChat = useOpenChat();
  const inboxEntryToList = useInboxRowToList();
  const drawer = presentation === "drawer";
  const onChat = parseChatRoute(pathname).kind !== "outside" || pathname === NEW_CHAT_PROJECT_ROUTE;
  // When a project or All is pressed while on a chat, the chat stays open and the list changes: light that project or
  // All on the rail until the person opens a chat or leaves for another route.
  const [projectLitPath, setProjectLitPath] = useState<string | null>(null);
  if (projectLitPath !== null && projectLitPath !== pathname) {
    setProjectLitPath(null);
  }
  const preferProject = projectLitPath !== null && projectLitPath === pathname;
  // A chat needs a project, so under All a new one starts at the page that asks which.
  const asksProject = enabled && allProjects;
  const chatsTo = asksProject ? NEW_CHAT_PROJECT_ROUTE : scopedAgentId ? `/chat/${encodeURIComponent(scopedAgentId)}` : "/";

  const go = (to: string) => {
    if (to !== pathname) navigate(to);
    onNavigate();
  };

  /** Opens the chats screen (a fresh chat for the scoped agent, or the project chooser under All), even from an open chat. */
  const toChats = (agentId: string | null, to: string) => {
    if (drawer) return onListed("chats");
    if (isNewChatPath(pathname) && !asksProject) return onNavigate();
    if (!asksProject) resetChat(agentId ?? undefined);
    go(to);
  };

  /** Chats with the list set to one agent, as the list's own agent filter does it. */
  const toAgent = (agentId: string) => {
    const newChatTo = newChatPathForSelection(agentId);
    setSelectedAgentId(agentId);
    // An address that names an agent decides the list over the choice just made, so it has to change too. On the
    // desktop an agent's own page gives way to Chats below.
    if (sidebarAgentRouteIntent(pathname).kind !== "none" && (drawer || isNewChatPath(pathname))) {
      navigate(agentPagePathForSelection(pathname, agentId) ?? newChatTo, { replace: true });
    }
    if (!drawer && onChat) return onNavigate();
    toChats(agentId, asksProject ? NEW_CHAT_PROJECT_ROUTE : newChatTo);
  };

  /**
   * All, or one project. A chat stays open; one item's own page gives way, since the item may not be in there. Where the
   * page stays, a list that floats stays too: it is what the press changed.
   */
  const toProject = (entry: Pick<AppRailEntry, "kind" | "ref" | "here">) => {
    const all = entry.kind === "builtin";
    writeSidebarProjectScope(all ? "all" : "project");
    if (onChat) setProjectLitPath(pathname);
    if (drawer) onListed("chats");
    // In the untouched default state All is in scope (`here: true`) while
    // ProjectContext still holds a concrete project. Clicking All by hand must
    // still enter explicit all-projects mode (so New chat asks which project);
    // clicking the already-active concrete project narrows the sidebar without
    // leaving its entity route.
    const alreadyInContext = all
      ? allProjects
      : entry.here || (!allProjects && scopeProjectId === entry.ref);
    if (alreadyInContext) {
      if (!all && pathname === NEW_CHAT_PROJECT_ROUTE) {
        clearSession();
        go("/");
      }
      return;
    }
    if (all) setAllProjects(true);
    else setSelectedProjectId(entry.ref);
    if (!all && pathname === NEW_CHAT_PROJECT_ROUTE) {
      // The page asks which project the chat is for, and this answers it.
      clearSession();
      go("/");
    } else if (all && isNewChatPath(pathname)) {
      // A blank chat is not kept under All: `ProjectScopeRouteGuard` would send the person to the Dashboard.
      go(NEW_CHAT_PROJECT_ROUTE);
    } else if (shouldOpenProjectDashboardAfterSwitch(pathname, { preserveChatRoutes: true })) {
      go(PROJECT_DASHBOARD_ROUTE);
    }
  };

  const press = (entry: AppRailEntry, event?: MouseEvent<HTMLElement>) => {
    if (entry.kind === "project" || (entry.kind === "builtin" && entry.ref === "all")) return toProject(entry);
    // Any non-project press (including pressing Chats or an already-open pinned chat) returns the rail highlight to the
    // chat or page itself.
    setProjectLitPath(null);
    if (entry.kind === "agent") return toAgent(entry.ref);
    if (entry.kind === "chat") {
      requestChatProjectAdoption(entry.ref);
      if (!entry.current) openChat(entry.ref);
      return onNavigate();
    }
    if (entry.kind === "builtin") {
      if (entry.ref === "chats") return toChats(scopedAgentId, chatsTo);
      if (drawer && (entry.ref === "dashboard" || entry.ref === "manage")) return onListed(entry.ref);
      // With an entry open the Inbox goes back to its list, as Back does.
      if (entry.ref === "inbox" && event && inboxEntryToList(event)) return onNavigate();
    }
    if (entry.to) go(entry.to);
  };

  const openPage = (page: AppRailPage) => {
    setProjectLitPath(null);
    go(page.to);
  };

  return { press, switchProject: toProject, openPage, chatsTo, preferProject };
}
