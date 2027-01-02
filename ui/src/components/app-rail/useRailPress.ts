import type { MouseEvent } from "react";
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
import type { AppRailEntry, AppRailPresentation } from "./app-rail-types";

export interface RailPressOptions {
  presentation: AppRailPresentation;
  /** The agent the chat list is set to, or null for main and for every agent. */
  scopedAgentId: string | null;
  /** Drawer: closes the inline Projects list so the chat list shows beside the rail without closing the Menu. */
  onShowChats?: () => void;
  /** Closes the drawer, or the list that floats. */
  onNavigate: () => void;
}

/**
 * Picking a concrete project (from the Projects panel or a pinned project on the desktop rail) opens that project's
 * chats screen, as Chats does. Picking "All projects" keeps him where he is (save for a blank chat or an entity
 * detail route). In the phone drawer, a pick closes the Projects list and shows that project's chats with the Menu
 * still open.
 */
export function useRailProjectSwitch({ presentation, scopedAgentId, onShowChats, onNavigate }: RailPressOptions) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { allProjects, scopeProjectId, setAllProjects, setSelectedProjectId } = useProject();
  const { clearSession, resetChat } = useSession();
  const drawer = presentation === "drawer";
  const concreteChatsTo = scopedAgentId ? `/chat/${encodeURIComponent(scopedAgentId)}` : "/";

  const go = (to: string) => {
    if (to !== pathname) navigate(to);
    onNavigate();
  };

  return (entry: Pick<AppRailEntry, "kind" | "ref" | "here">) => {
    const all = entry.kind === "builtin";
    writeSidebarProjectScope(all ? "all" : "project");
    if (drawer) {
      onShowChats?.();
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
        clearSession();
        go("/");
      } else if (all && isNewChatPath(pathname)) {
        go(NEW_CHAT_PROJECT_ROUTE);
      } else if (shouldOpenProjectDashboardAfterSwitch(pathname, { preserveChatRoutes: true })) {
        go(PROJECT_DASHBOARD_ROUTE);
      }
      return;
    }

    if (all) {
      if (!allProjects) setAllProjects(true);
      if (isNewChatPath(pathname)) {
        // A blank chat is not kept under All: `ProjectScopeRouteGuard` would send the person to the Dashboard.
        go(NEW_CHAT_PROJECT_ROUTE);
      } else if (shouldOpenProjectDashboardAfterSwitch(pathname, { preserveChatRoutes: true })) {
        go(PROJECT_DASHBOARD_ROUTE);
      }
      return;
    }

    if (allProjects || scopeProjectId !== entry.ref) setSelectedProjectId(entry.ref);
    if (isNewChatPath(pathname)) {
      if (concreteChatsTo !== pathname) navigate(concreteChatsTo);
      onNavigate();
    } else {
      resetChat(scopedAgentId ?? undefined);
      go(concreteChatsTo);
    }
  };
}

/**
 * What a press on each entry does. In the drawer, what only changes the list beside the rail leaves the page alone,
 * because the phone's Menu closes on every change of route.
 */
export function useRailPress({ presentation, scopedAgentId, onShowChats, onNavigate }: RailPressOptions) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { enabled, allProjects } = useProject();
  const { resetChat, setSelectedAgentId } = useSession();
  const openChat = useOpenChat();
  const inboxEntryToList = useInboxRowToList();
  const drawer = presentation === "drawer";
  const onChat = parseChatRoute(pathname).kind !== "outside" || pathname === NEW_CHAT_PROJECT_ROUTE;
  // A chat needs a project, so under All a new one starts at the page that asks which.
  const asksProject = enabled && allProjects;
  const concreteChatsTo = scopedAgentId ? `/chat/${encodeURIComponent(scopedAgentId)}` : "/";
  const chatsTo = asksProject ? NEW_CHAT_PROJECT_ROUTE : concreteChatsTo;
  const toProject = useRailProjectSwitch({ presentation, scopedAgentId, onShowChats, onNavigate });

  const go = (to: string) => {
    if (to !== pathname) navigate(to);
    onNavigate();
  };

  /** Opens the chats screen (a fresh chat for the scoped agent, or the project chooser under All), even from an open chat. */
  const toChats = (agentId: string | null, to: string) => {
    if (drawer) {
      onShowChats?.();
      return;
    }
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

  const press = (entry: AppRailEntry, event?: MouseEvent<HTMLElement>) => {
    if (entry.kind === "project" || (entry.kind === "builtin" && entry.ref === "all")) return toProject(entry);
    if (entry.kind === "agent") return toAgent(entry.ref);
    if (entry.kind === "chat") {
      requestChatProjectAdoption(entry.ref);
      if (!entry.current) openChat(entry.ref);
      return onNavigate();
    }
    if (entry.kind === "builtin") {
      if (entry.ref === "chats") return toChats(scopedAgentId, chatsTo);
      // With an entry open the Inbox goes back to its list, as Back does.
      if (entry.ref === "inbox" && event && inboxEntryToList(event)) return onNavigate();
    }
    if (entry.to) go(entry.to);
  };

  return { press, switchProject: toProject, chatsTo };
}
