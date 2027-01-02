import { useMemo, useState } from "react";
import { AppWindow } from "lucide-react";
import { useLocation } from "react-router-dom";
import { useInboxSourcesOptional } from "@/components/inbox-unified/inbox-sources-context";
import { useCornerInbox } from "@/components/shell/corner-page-slot";
import type { NavNode } from "@/components/nav/nav-tree";
import { DEFAULT_DASHBOARD_PAGE_ID, pageHref, pageVisibleInProject, type AppPage } from "@/components/pages/page-types";
import { SIDEBAR_PAGE_KEY_PREFIX } from "@/components/pages/useSidebarPages";
import { chatTitleOrDefault } from "@/components/session-helpers";
import { useProject } from "@/contexts/ProjectContext";
import { useGatewayStatus } from "@/gateway/hooks";
import { useSessionIndexEntry } from "@/gateway/sessionIndexReadCache";
import { useUnreadChats } from "@/hooks/useUnreadChats";
import { filterChatCapableAgents } from "@/lib/agent-detail-policy";
import { sessionKeyFromChatPath } from "@/lib/chat-routes";
import { resolveSidebarAllProjects, useSidebarProjectScope } from "@/lib/sidebar-project-scope";
import { useAgentList } from "@/monitors/hooks";
import { appRailGroups, appRailProjectEntry, type AppRailInput } from "./app-rail-entries";
import { appRailOffers, type AppRailOffers } from "./app-rail-offers";
import type { SavedRailEntry } from "./app-rail-order";
import type { AppRailEntry, AppRailGroups } from "./app-rail-types";
import { useRailChats, useRailChatsRead } from "./useRailChats";

export interface RailGroupsOptions extends Pick<AppRailInput, "inboxBadge" | "trashCount" | "chatsTo"> {
  nav: readonly NavNode[];
  /** The person's own pages that are on the menu here. */
  ownPages: readonly NavNode[];
  /** Every page of theirs, on the menu or not. */
  pages: readonly AppPage[];
  saved: readonly SavedRailEntry[];
  /** True only when connected to an older runtime without `apps.rail.update`. */
  legacyRuntime?: boolean;
}

/**
 * The projects as the rail draws them. Null while they are switched off or it is not known which one the person is in.
 *
 * Under explicit `v: 3` membership, every project present in `saved` shows while the project exists (never gated on
 * `pinnedProjectIds`, so projects survive full restore even from older backups that did not carry `is_pinned`); a project
 * pinned in the project list before the ribbon existed stays off the ribbon until added. A lost connection takes the
 * projects from the context until it is back, and the rail keeps the last ones so long, or every entry under them would
 * jump up and down again.
 */
function useRailProjects(saved: readonly SavedRailEntry[], connected: boolean, legacyRuntime = false): AppRailInput["projects"] {
  const { enabled, ready, allProjects, selectedProject, projects, pinnedProjectIds } = useProject();
  const sidebarProjectScope = useSidebarProjectScope();
  const sidebarAllProjects = resolveSidebarAllProjects({
    projectsEnabled: enabled,
    contextAllProjects: allProjects,
    sidebarScopeMode: sidebarProjectScope,
  });
  const live = useMemo(() => {
    if (!enabled || !ready || (!allProjects && !selectedProject)) return null;
    const byId = new Map(projects.map((project) => [project.id, project]));
    const pinned = legacyRuntime
      ? [...pinnedProjectIds].flatMap((id) => byId.get(id) ?? [])
      : saved
          .filter((line) => line.kind === "project" && !line.hidden)
          .flatMap((line) => byId.get(line.ref) ?? []);
    return {
      current: sidebarAllProjects ? null : selectedProject,
      pinned,
    };
  }, [allProjects, enabled, legacyRuntime, pinnedProjectIds, projects, ready, saved, selectedProject, sidebarAllProjects]);
  const [last, setLast] = useState(live);
  if (connected && last !== live) setLast(live);
  return connected ? live : last;
}

/** The rail's entries in their built-in order, from the app's own state, and what the plus has to offer beside them. */
export function useRailGroups({ pages, saved, legacyRuntime, ...input }: RailGroupsOptions): {
  groups: AppRailGroups;
  projectEntry: AppRailEntry | null;
  projectPending: boolean;
  offers: AppRailOffers;
  groupsRead: boolean;
} {
  const { pathname } = useLocation();
  const { enabled, ready, allProjects, scopeProjectId, projects } = useProject();
  const connected = useGatewayStatus().status === "connected";
  const railProjects = useRailProjects(saved, connected, legacyRuntime);
  const roster = useAgentList();
  const openRow = useSessionIndexEntry(sessionKeyFromChatPath(pathname));
  const chatKeys = saved.filter((line) => line.kind === "chat").map((line) => line.ref);
  const railChats = useRailChats(chatKeys);
  const chatsRead = useRailChatsRead(chatKeys);
  const unreadChats = useUnreadChats();
  const cornerInbox = useCornerInbox();
  const inboxSources = useInboxSourcesOptional();
  const inboxFlash = !cornerInbox && inboxSources?.flash ? { flash: true, flashKey: inboxSources.flashKey } : undefined;

  // From every agent there is, as the chat list names them: a chat can be with one that takes no new chats.
  const agentNames = new Map(roster.map((agent) => [agent.id, agent.name || agent.id]));
  const chats = railChats.map(({ agentId, ...chat }) => ({ ...chat, agentName: agentNames.get(agentId) }));
  const agents = filterChatCapableAgents(roster);
  const onRail = new Set(saved.filter((line) => line.kind === "agent").map((line) => line.ref));
  const ownPageKeys = new Set(input.ownPages.map((node) => node.key));
  const savedPageIds = new Set(saved.filter((line) => line.kind === "page" && !line.hidden).map((line) => line.ref));
  const extraSavedPages: NavNode[] = legacyRuntime
    ? []
    : pages
        .filter(
          (page) =>
            page.id !== DEFAULT_DASHBOARD_PAGE_ID &&
            savedPageIds.has(page.id) &&
            !ownPageKeys.has(`${SIDEBAR_PAGE_KEY_PREFIX}${page.id}`) &&
            pageVisibleInProject(page, { enabled, allProjects, scopeProjectId }),
        )
        .map((page) => ({
          key: `${SIDEBAR_PAGE_KEY_PREFIX}${page.id}`,
          to: pageHref(page.id),
          label: page.title,
          icon: AppWindow,
        }));
  // Keep the last known pages while the connection is away: ProjectContext drops enabled and scopeProjectId on
  // disconnect, which would otherwise admit other projects' pages into both input.ownPages and extraSavedPages.
  const liveOwnPages = [...input.ownPages, ...extraSavedPages];
  const ownPagesSig = liveOwnPages.map((node) => `${node.key}\0${node.label}\0${node.to ?? ""}`).join("\n");
  const [lastOwnPages, setLastOwnPages] = useState(() => ({ sig: ownPagesSig, nodes: liveOwnPages }));
  if (connected && lastOwnPages.sig !== ownPagesSig) setLastOwnPages({ sig: ownPagesSig, nodes: liveOwnPages });
  const railOwnPages = connected ? liveOwnPages : lastOwnPages.nodes;
  const groups = appRailGroups({
    ...input,
    inboxFlash,
    ownPages: railOwnPages,
    pathname,
    projects: railProjects,
    unreadChats,
    chats,
    agents: agents.filter((agent) => onRail.has(agent.id)),
  });
  const projectEntry = appRailProjectEntry({ projects: railProjects, unreadChats });
  // Keep an empty slot of the same height until it is known that projects are off, so the entries below never jump on load.
  const projectPending = projectEntry === null && !(ready && !enabled);
  const offers = appRailOffers({
    groups,
    saved,
    projects: enabled ? projects : null,
    pages,
    agents,
    openChat: openRow ? { sessionKey: openRow.sessionKey, title: chatTitleOrDefault(openRow.title) } : null,
  });
  // The projects, the saved chats, and the agents where one is saved: each arrives in its own time.
  const groupsRead = ready && chatsRead && (onRail.size === 0 || roster.length > 0);
  return { groups, projectEntry, projectPending, offers, groupsRead };
}
