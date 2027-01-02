// Sidebar recent chats -- native scroll with sticky day headers + pin toggle
import { Fragment, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { OverlayScrollbar } from "@/components/OverlayScrollbar";
import { Archive, ArrowDown, ArrowUp, ChevronDown, ChevronUp, Folder, FolderInput, Loader2, Search, Trash2, X } from "lucide-react";
import { useActiveSessionKeys } from "@/hooks/useActiveSessionKeys";
import { useChatsNeedingYou } from "@/hooks/useChatsNeedingYou";
import { useSession } from "@/contexts/SessionContext";
import { useOperatorIdentity } from "@/contexts/OperatorIdentityContext";
import { useAgentUsage, rankAgentsByUsage } from "@/hooks/useAgentUsage";
import { agentPagePathForSelection, newChatPathForSelection, resolveSidebarAgentScope, sidebarAgentIdForPath, sidebarAgentRouteIntent } from "@/lib/sidebar-agent-scope";
import { resolveSidebarAllProjects, useSidebarProjectScope } from "@/lib/sidebar-project-scope";
import { canChatWithAgent, filterSessionBrowsableAgents } from "@/lib/agent-detail-policy";
import { useAgentsMonitor, type TaggedSessionRow } from "@/monitors/hooks";
import type { AgentEntry } from "@/monitors/agents";
import { GatewayContext } from "@/gateway/store";
import { useFeatures } from "@/gateway/hooks";
import { beginEarlyChatOpen } from "@/gateway/chatOpenCoordinator";
import { sessionTitle } from "@/components/session-helpers";
import { RowActionsContextMenu, type RowAction } from "@/components/RowActionsMenu";
import { ProjectPickerPanel } from "@/components/ProjectPicker";
import { COARSE_ROW } from "@/components/sidebar/drawer-rows";
import { FolderPickerPanel } from "@/components/sidebar/recent-chats/FolderPicker";
import { FolderTree, type FolderTreeHandle } from "@/components/sidebar/recent-chats/FolderTree";
import { SidebarChatDropZone } from "@/components/sidebar/recent-chats/SidebarChatDropZone";
import {
  aggregateFolderStats,
  chatFolderRef,
  moveKeysAroundTarget,
  nextPinnedDisplayMode,
  orderRowsByKeys,
  orderedFolderRows,
  useAllProjectChatFolders,
  useChatFolders,
  visibleFolderIds,
  type ChatFolderRef,
  type ScopedChatFolderAssignment,
} from "@/hooks/useChatFolders";
import { useInlineRename } from "@/hooks/useInlineRename";
import { useUnreadChats } from "@/hooks/useUnreadChats";
import { SidebarChatSelectionControls, type SidebarDeleteProgress, type SidebarSelectionBusyAction } from "@/components/sidebar/recent-chats/SidebarChatSelectionControls";
import { useProject } from "@/contexts/ProjectContext";
import { requestChatProjectAdoption } from "@/lib/chat-project-adoption";
import { moveChatToTrash, permanentlyDeleteChat, type ChatTrashCandidate } from "@/lib/chat-trash";
import { errorMessage, showPersistentTrashError } from "@/lib/trash-notifications";
import { afterNextPaint, beginSidebarChatNavigation, finishSidebarNavigation, pushSidebarChatHistoryEntry } from "@/lib/sidebar-navigation";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { isNewChatPath, sessionKeyFromChatPath } from "../nav-items";
import { UnreadCountBadge, UnreadDot } from "./row-parts";
import { SIDEBAR_GROUP_HEADER, SIDEBAR_GROUP_HEADING, SIDEBAR_GROUP_TOGGLE } from "./list-classes";
import { SidebarFilterMenu } from "./SidebarFilterMenu";
import { SidebarAgentPicker } from "./SidebarAgentPicker";
import { focusAfterAgentChange, useAgentPickerOpen, type AgentFocusTarget } from "./useAgentPickerOpen";
import { latestNestedActivity, nestedHarnessKeys, withoutNestedHarnessRows } from "./nested-harness";
import { SIDEBAR_DEFAULT_HELPER_LIMIT, SidebarTeamRows } from "./SidebarTeamRows";
import { togglesLeadHelpers, useLeadHelperCollapse } from "./lead-helper-collapse";
import { useSessionTeam, type SessionTeam, type SessionTeamRow } from "@/hooks/useSessionTeam";
import {
  quickFilterOf,
  readPersistedSidebarFilter,
  sidebarEmptyStateText,
  sidebarFilterRequest,
  sidebarFilterScopeKey,
  sidebarFilterSummary,
  writePersistedSidebarFilter,
  type SidebarFilter,
} from "@/lib/sidebarFilter";
import {
  type SessionMenuAction,
  displayTitle,
  groupByDay,
  mergeUniqueSidebarSessions,
  partitionOrganisedSidebarSessions,
  recentDropCandidateKeys,
} from "./session-rows";
import { useSidebarFolderPages, type SidebarFolderRows } from "./useSidebarFolderPages";
import { useSidebarSessions } from "./useSidebarSessions";
import { holdFolderRows, holdRows } from "./list-hold";
import { useHandOnList } from "./useHandOnList";
import { useHeld } from "./useHeld";
import { useHeldTeam, useNoteShownTeams } from "./useHeldTeam";
import { useOpenRowInView } from "./useOpenRowInView";
import { useChatListScroll } from "./useChatListScroll";
import { useChatPinning } from "./useChatPinning";
import { useChatBulkActions } from "./useChatBulkActions";
import { useChatSelectionGestures } from "./useChatSelectionGestures";
import { useDragEdgeScroll } from "./useDragEdgeScroll";
import { useLiveTelephoneCallKeys } from "@/lib/telephony-call-store";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { renderChatRow as chatRow, type ChatRowContext } from "./ChatRow";
import { PinnedChatsSection } from "./PinnedChatsSection";
import { chatRowContent, supportsChatInitials } from "./chat-picture";
import { SidebarChatSearch } from "@/components/sidebar/chat-search/SidebarChatSearch";
import { useSearchedChatRows } from "@/components/sidebar/chat-search/useSearchedChatRows";
import { StarterChatsSection } from "./StarterChatsSection";
import { showsStarterChatsForScope } from "./starter-chats";
import { useStarterChats } from "./useStarterChats";

const ChatPictureDialog = lazyWithRetry(() => import("./ChatPictureDialog"));
const PINS_DEFAULT = 6;

/**
 * The Sidekick side panel's use of this list (pages/SidekickPanel.tsx). The
 * panel used to draw a list of its own from the same hooks, and it lagged
 * behind this one: no day groups, no "Mark all read", no unread filter, no
 * Show / All / Hidden on the pinned and folder sections (operator,
 * 2026-09-13: "can we have the same 'all' unread / view all type controls ...
 * why dont we just use the sidebar code, but styled for this?"). So the panel
 * mounts this list and tells it three things it cannot read for itself: the
 * agent its header has open (the site's list reads the agent scope off the
 * route and the shared selection), the chat it has open (the site's list reads
 * that off `/chat/...`), and how to open a chat on the panel's own route.
 * The project scope is the shared one, which the panel's footer picker sets
 * (SidekickFooter): "All projects" by default, or one project, and the list
 * follows it as the site's does (operator, 2026-09-13: "the project setting
 * doesnt seem to affect chats list at all", after an earlier build pinned
 * the panel to every project).
 */
export interface SidebarRecentChatsSidekickScope {
  agentId: string | null;
  activeKey: string | null;
  onOpen: (sessionKey: string) => void;
}

export interface SidebarRecentChatsProps {
  agents: AgentEntry[];
  agentsReady: boolean;
  onNavigate?: () => void;
  menuPulse?: number;
  onPickerActivity?: () => void;
  topContent?: ReactNode;
  /** Desktop with the app rail: the control at the right of the single top search row (New chat pencil). */
  topRowEnd?: ReactNode;
  sidekick?: SidebarRecentChatsSidekickScope;
  /**
   * The chat search under the agent row opened or emptied, told in the same event, so the sidebar hides the
   * person's card in the same render as the list (Frank, 2026-11-15).
   */
  onSearchOpenChange?: (open: boolean) => void;
}

/**
 * The team a just-opened chat can be given before its own answer lands, from
 * teams already in hand: the team shown last (the chat's root, its lead, a
 * chat below it in the chain) and the root's team (which names every sibling).
 * Null when neither names the chat, and unused once the real answer is there.
 */
/**
 * The sidebar's team read: at most SIDEBAR_DEFAULT_HELPER_LIMIT (4) helpers by
 * default, most recent first, under its own cache key separate from the avatar
 * strip's 64-helper read; clicking "More helpers (N)" reveals the whole list.
 */
export function sidebarTeamQueryOptions(revealed: boolean): { allHelpers: true; helperLimit?: number } {
  return revealed ? { allHelpers: true } : { allHelpers: true, helperLimit: SIDEBAR_DEFAULT_HELPER_LIMIT };
}

export function inheritTeam(
  previous: SessionTeam | null,
  lastRoot: SessionTeam | null,
  activeKey: string | undefined,
  lastLead: SessionTeam | null = null,
): SessionTeam | null {
  const wanted = activeKey?.toLowerCase();
  if (!wanted) return null;
  const is = (row: SessionTeamRow | null | undefined) => !!row && row.key.toLowerCase() === wanted;
  const build = (leads: SessionTeamRow[], current: SessionTeamRow, from: SessionTeam): SessionTeam => ({
    rootKey: from.rootKey,
    depthMax: from.depthMax,
    leads,
    current,
    helpers: { active: [], moreCount: 0 },
    totalHelpers: 0,
  });
  if (previous?.current) {
    // Down one level: the chat is one of the previous chat's helpers.
    const child = previous.helpers.active.find(is);
    if (child) return build([...previous.leads, previous.current], child, previous);
    // Up the chain: the chat is one of the previous chat's leads.
    const at = previous.leads.findIndex(is);
    if (at >= 0) return build(previous.leads.slice(0, at), previous.leads[at] as SessionTeamRow, previous);
  }
  if (lastRoot?.current && lastRoot.leads.length === 0) {
    // Across: a sibling under the same root.
    const sibling = lastRoot.helpers.active.find(is);
    if (sibling) return build([lastRoot.current], sibling, lastRoot);
  }
  if (lastLead?.current) {
    // Across, deeper down: a sibling under the same lead, which is where a
    // click in the open chat's own level lands now that the level is shown
    // whole. Its chain is the lead's chain plus the lead.
    const sibling = lastLead.helpers.active.find(is);
    if (sibling) return build([...lastLead.leads, lastLead.current], sibling, lastLead);
  }
  return null;
}

/**
 * Where the open chat's team hangs in the list, from the open chat's key
 * (lower-cased), its team and the lower-cased keys the list holds, pinned
 * rows included.
 *
 * On the open chat's own row, unless the open chat is a helper: then on its
 * root lead's row, which is marked as the parent (`parentKey`), so selecting
 * a helper from the strip, the map or the list itself lands in the same place
 * (operator, 2026-09-16). The scope follows the helper's agent as it always
 * did, so the root's row is often not in the list any more: then `standIn` is
 * the root, drawn as a row at the top of the list for as long as the helper
 * is open, and the helper list hangs off that.
 *
 * A helper that has a row of its own while its root is not listed (pinned,
 * or under the Helpers filter) keeps its team on that row, no stand-in: the
 * chat that opened it on an "Opened by" line under the row, then its helpers.
 * Never above the row, where it sat between two unrelated pins and read as
 * the previous one's child (operator, 2026-10-13).
 */
export function sidebarTeamAnchor(
  activeKey: string | undefined,
  team: SessionTeam | null,
  listedKeys: ReadonlySet<string>,
): { anchorKey: string | undefined; parentKey: string | null; standIn: SessionTeamRow | null } {
  const rootKey = team && team.leads.length > 0 ? team.rootKey.toLowerCase() : "";
  const rootRowVisible = !!rootKey && listedKeys.has(rootKey);
  const helperRowVisible = !!activeKey && listedKeys.has(activeKey);
  const root = team?.leads[0];
  const standIn = root && !rootRowVisible && !helperRowVisible ? root : null;
  const rootAnchored = !!rootKey && (rootRowVisible || standIn !== null);
  const anchorKey = rootAnchored ? rootKey : activeKey;
  return {
    anchorKey,
    parentKey: rootAnchored && anchorKey !== activeKey ? rootKey : null,
    standIn,
  };
}

export function SidebarRecentChats({ agents, agentsReady, onNavigate, menuPulse, onPickerActivity, topContent, topRowEnd, sidekick, onSearchOpenChange }: SidebarRecentChatsProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const { activeSession, continueSession, forkSession, resetChat, selectedAgentId, setSelectedAgentId } = useSession();
  const gw = useContext(GatewayContext);
  const canChangePicture = supportsChatInitials(useFeatures());
  // The folders' local cache is keyed by the operator's name (their contact card).
  const chatFolderOwner = useOperatorIdentity().displayName;
  const {
    enabled: projectsEnabled,
    projects,
    allProjects,
    lastProjectId,
    ready: projectScopeReady,
  } = useProject();
  const sidebarProjectScope = useSidebarProjectScope();
  const sidebarAllProjects = resolveSidebarAllProjects({
    projectsEnabled,
    contextAllProjects: allProjects,
    sidebarScopeMode: sidebarProjectScope,
    isSidekick: Boolean(sidekick),
  });
  const projectOrganisation = projectScopeReady;
  const allProjectOrganisation = projectScopeReady && projectsEnabled && sidebarAllProjects;
  const concreteProjectOrganisation = projectScopeReady && !allProjectOrganisation;
  const concreteFolders = useChatFolders(
    chatFolderOwner,
    lastProjectId,
    concreteProjectOrganisation,
  );
  const allProjectFolders = useAllProjectChatFolders(
    chatFolderOwner,
    projects.map((project) => project.id),
    allProjectOrganisation,
  );
  const folders = allProjectOrganisation ? allProjectFolders : concreteFolders;
  const folderOwnerNames = useMemo(
    () => new Map(projects.map((project) => [project.id, project.name])),
    [projects],
  );
  const folderRefForId = useCallback((folderId: string): ChatFolderRef => (
    chatFolderRef(folderId) ?? { projectId: lastProjectId, folderId }
  ), [lastProjectId]);
  const folderTreeRef = useRef<FolderTreeHandle>(null);
  const beginNewFolder = () => {
    if (allProjectOrganisation) return;
    if (!folders.foldersHidden) {
      folderTreeRef.current?.beginNew();
      return;
    }
    folders.setFoldersHidden(false);
    requestAnimationFrame(() => folderTreeRef.current?.beginNew());
  };
  // The sidebar's whole filter, persisted per browser so a user's saved choice
  // survives reload while new browsers default to "My chats" (T-1212).
  const [chatFilter, setChatFilterState] = useState<SidebarFilter>(() => readPersistedSidebarFilter());
  // Non-null while the mark-all-read confirmation is open; the number is the
  // count the dry run reported for the current scope.
  const [markAllReadCount, setMarkAllReadCount] = useState<number | null>(null);
  const [markAllReadBusy, setMarkAllReadBusy] = useState(false);
  // The number on the cog menu's "Mark all read" button: what the current
  // selection would clear. Fetched while the menu is open, null otherwise.
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const [filterUnreadCount, setFilterUnreadCount] = useState<number | null>(null);
  const sidebarAgents = useMemo(() => filterSessionBrowsableAgents(agents), [agents]);

  // Highlight the open chat's row from the URL so selection moves in the same
  // render as navigation. activeSession is only a fallback for legacy paths;
  // new-chat routes deliberately clear the highlight. Keys are lowercased
  // because deep-linked URLs can differ in case from the index.
  const onChatSurface = location.pathname === "/" || location.pathname === "/chat" || location.pathname.startsWith("/chat/");
  const activeKey = sidekick
    ? sidekick.activeKey?.toLowerCase()
    : onChatSurface && !isNewChatPath(location.pathname)
      ? (sessionKeyFromChatPath(location.pathname) ?? activeSession?.key)?.toLowerCase()
      : undefined;
  // The open chat's team, slid open around its row: its helpers below, capped
  // at SIDEBAR_DEFAULT_HELPER_LIMIT until "More helpers (N)" is clicked. Its
  // own cache key, separate from the avatar strip's 64-helper read.
  const activeTeamKey = sidekick
    ? sidekick.activeKey ?? ""
    : onChatSurface && !isNewChatPath(location.pathname)
      ? (sessionKeyFromChatPath(location.pathname) ?? activeSession?.key ?? "")
      : "";
  // The fold and the reveal of the open lead's helper list (see
  // lead-helper-collapse.ts). Read here because the reveal decides how much
  // of the team the queries below ask for.
  const helperCollapse = useLeadHelperCollapse(activeKey);
  const listRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // Nothing moves under a hand on the list: its rows, and the helpers open under one, keep their order (list-hold.ts).
  const handOnList = useHandOnList(scrollRef);
  const shownTeamsRef = useRef<ReadonlyMap<string, SessionTeam>>(new Map());
  const { team: fetchedTeam } = useSessionTeam(
    activeTeamKey || null,
    sidebarTeamQueryOptions(helperCollapse.isRevealed(activeTeamKey)),
  );
  // A freshly opened helper has no team until its answer lands, but the team
  // shown a moment ago (its root's) already names it as a helper. Until the
  // answer arrives, that names the root and the helper, so the stand-in row
  // and the helper list render in the same frame as the switch instead of
  // one fetch later, which read as the list jumping twice (operator,
  // 2026-09-16). The inherited team has no helpers of its own; the answer
  // fills those in.
  const heldTeam = useHeldTeam(fetchedTeam, handOnList, shownTeamsRef);
  const lastTeamRef = useRef<SessionTeam | null>(null);
  if (heldTeam) lastTeamRef.current = heldTeam;
  const lastRootTeamRef = useRef<SessionTeam | null>(null);
  const lastLeadTeamRef = useRef<SessionTeam | null>(null);
  const activeTeam = heldTeam
    ?? inheritTeam(lastTeamRef.current, lastRootTeamRef.current, activeKey, lastLeadTeamRef.current);
  // While a helper is open, its root lead's team as well: the root's helper
  // list is what stays open under the root's row, with the open helper
  // highlighted in it. The key is empty for a root chat, so this asks for
  // nothing then; for a helper it is usually the team fetched a moment ago
  // when the root was open, served from the cache.
  const activeRootKey = activeTeam && activeTeam.leads.length > 0 ? activeTeam.rootKey : "";
  const { team: fetchedRootTeam } = useSessionTeam(
    activeRootKey || null,
    sidebarTeamQueryOptions(helperCollapse.isRevealed(activeRootKey)),
  );
  const activeRootTeam = useHeldTeam(fetchedRootTeam, handOnList, shownTeamsRef);
  if (activeRootTeam) lastRootTeamRef.current = activeRootTeam;
  // And, for a chat deeper than level one, its immediate lead's team: that
  // lead's helper list is the open chat's own level, which stays open around
  // it. Without it the root's team names only the level-one helpers, so the
  // open chat stood alone on its level and its siblings vanished the moment
  // it was selected (operator, 2026-09-18). At level one the lead IS the root
  // and the key is empty here, so nothing more is asked for.
  const activeLeadKey = activeTeam && activeTeam.leads.length > 1
    ? activeTeam.leads[activeTeam.leads.length - 1]?.key ?? ""
    : "";
  const { team: fetchedLeadTeam } = useSessionTeam(
    activeLeadKey || null,
    sidebarTeamQueryOptions(helperCollapse.isRevealed(activeLeadKey)),
  );
  const activeLeadTeam = useHeldTeam(fetchedLeadTeam, handOnList, shownTeamsRef);
  if (activeLeadTeam) lastLeadTeamRef.current = activeLeadTeam;
  useNoteShownTeams(shownTeamsRef, handOnList, [activeTeam, activeRootTeam, activeLeadTeam]);

  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [selectionBusyAction, setSelectionBusyAction] = useState<SidebarSelectionBusyAction>(null);
  const [draggedChatKeys, setDraggedChatKeys] = useState<string[]>([]);
  const [pinnedDropTarget, setPinnedDropTarget] = useState<{
    key: string;
    position: "before" | "after";
  } | null>(null);
  useEffect(() => {
    if (draggedChatKeys.length === 0) setPinnedDropTarget(null);
  }, [draggedChatKeys.length]);
  const [deleteSelectionOpen, setDeleteSelectionOpen] = useState(false);
  const [deleteProgress, setDeleteProgress] = useState<SidebarDeleteProgress | null>(null);
  const {
    activeSessionKeys,
    refresh: refreshActiveSessionKeys,
  } = useActiveSessionKeys(selectionMode);
  const routeScopeIntent = sidebarAgentRouteIntent(location.pathname);
  // The panel's header owns the agent; the site's list reads it off the route
  // and the shared selection.
  const requestedAgentId = sidekick ? sidekick.agentId : sidebarAgentIdForPath(location.pathname, selectedAgentId);
  const agentScope = resolveSidebarAgentScope(sidebarAgents, requestedAgentId, agentsReady);
  const projectSelectedAgentId = agentScope.agentId;
  const starterChats = useStarterChats(!sidekick);
  const interactionScopeKey = projectScopeReady
    ? `${sidebarAllProjects ? "all-projects" : `project:${lastProjectId}`}::${allProjectOrganisation ? "all-folders" : "project-folders"}::${projectOrganisation ? "organised" : "flat"}::${projectSelectedAgentId ?? "all-agents"}::${sidebarFilterScopeKey(chatFilter)}`
    : "__pending__";
  // Same rule as `useChatSelectionGestures`: a scope change drops a selection
  // that no longer applies, but never mid-action -- closing the delete dialog
  // takes the progress and Cancel controls away from work that keeps running.
  const [dragScopeKey, setDragScopeKey] = useState(interactionScopeKey);
  if (dragScopeKey !== interactionScopeKey && selectionBusyAction === null) {
    setDragScopeKey(interactionScopeKey);
    setSelectedKeys(new Set());
    setSelectionMode(false);
    setDraggedChatKeys([]);
    setPinnedDropTarget(null);
    setDeleteSelectionOpen(false);
  }
  const folderPrefetchFolders = useMemo(
    () => !projectOrganisation || folders.foldersHidden
      ? []
      : orderedFolderRows(folders.folders)
        .slice(0, 10)
        .map(({ folder }) => folderRefForId(folder.id)),
    [folderRefForId, folders.folders, folders.foldersHidden, projectOrganisation],
  );
  const folderIdsKey = useMemo(
    () => folders.folders.map((folder) => folder.id).join("\u0000"),
    [folders.folders],
  );
  const folderAssignmentsKey = useMemo(
    () => JSON.stringify(Object.entries(folders.assign).sort(([left], [right]) => (
      left < right ? -1 : left > right ? 1 : 0
    ))),
    [folders.assign],
  );
  const folderMembershipRef = useRef({
    assignmentsKey: folderAssignmentsKey,
    folderIdsKey,
    revision: 0,
  });
  if (
    folderMembershipRef.current.assignmentsKey !== folderAssignmentsKey
    || folderMembershipRef.current.folderIdsKey !== folderIdsKey
  ) {
    folderMembershipRef.current = {
      assignmentsKey: folderAssignmentsKey,
      folderIdsKey,
      revision: folderMembershipRef.current.revision + 1,
    };
  }
  const folderMembershipRevision = folderMembershipRef.current.revision;
  const folderRowsRef = useRef<SidebarFolderRows | null>(null);
  const {
    sessions: recentSessions,
    pinned,
    loading,
    loadingMore,
    initialLoading,
    hasMore,
    folderStats: directFolderStats,
    prefetchedFolderPages,
    loadMore,
    markReadLocal,
    patchTitleLocal,
    removeLocal: removeRecentLocal,
    rereadRow,
    refetch,
  } = useSidebarSessions(
    agentsReady ? sidebarAgents : [],
    projectSelectedAgentId,
    lastProjectId,
    sidebarAllProjects,
    allProjectOrganisation,
    projectOrganisation,
    chatFilter,
    projectScopeReady && agentScope.ready,
    folderMembershipRevision,
    folderPrefetchFolders,
    folders.pinnedMode === "expanded",
    false,
    folderRowsRef,
  );
  const {
    folderSessions,
    folderPageStatus,
    ensureFolder,
    loadMoreFolder,
    markReadLocal: markFolderReadLocal,
    patchTitleLocal: patchFolderTitleLocal,
    removeLocal: removeFolderLocal,
  } = useSidebarFolderPages({
    agents: agentsReady ? sidebarAgents : [],
    filterAgentId: projectSelectedAgentId,
    projectId: lastProjectId,
    allProjects: sidebarAllProjects,
    allProjectFolders: allProjectOrganisation,
    filter: chatFilter,
    scopeReady: projectOrganisation && projectScopeReady && agentScope.ready,
    membershipRevision: folderMembershipRevision,
    prefetchedPages: prefetchedFolderPages,
    prefetching: loading,
    prefetchFolders: folderPrefetchFolders,
    rowsRef: folderRowsRef,
  });
  // Another view is the person's own doing: its rows come as they are until it has been read.
  const settledScopeRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!loading) settledScopeRef.current = interactionScopeKey;
  }, [interactionScopeKey, loading]);
  const holding = handOnList && settledScopeRef.current === interactionScopeKey;
  // The rows the list held when the hand came, and those it has let in since. Under Unread or Read only the rows on
  // screen: a chat leaves such a view by being read, and its next message brings it back as a new row.
  const keepsLeftRows = holding && sidebarFilterRequest(chatFilter).unread === undefined;
  const knownKeysRef = useRef<ReadonlySet<string>>(new Set());
  // Pins stand above every other filter as they are. Under the Unread chip the rows are what its number counts: unread
  // chats that the person has written in.
  const countsUnread = !sidekick && quickFilterOf(chatFilter) === "unread";
  const shownPins = useMemo(
    () => (countsUnread ? pinned.filter((row) => row.mine && row.unreadAgentCount > 0) : pinned),
    [countsUnread, pinned],
  );
  const heldPinned = useHeld(shownPins, holding, (shown, live) => holdRows(shown, live, knownKeysRef.current, false));
  const mergedSessions = useMemo(() => {
    if (!projectOrganisation) return recentSessions;
    return mergeUniqueSidebarSessions(recentSessions, folderSessions);
  }, [folderSessions, projectOrganisation, recentSessions]);
  // A harness chat an open team draws under its starter is listed there only
  // (nested-harness.ts); under the Helpers filter the flat list is the point.
  const listsChats = chatFilter.chats === "lead" || chatFilter.chats === "all";
  const nestedKeys = useMemo(
    () => listsChats ? nestedHarnessKeys([activeTeam, activeRootTeam, activeLeadTeam]) : new Set<string>(),
    [activeLeadTeam, activeRootTeam, activeTeam, listsChats],
  );
  const sessions = useMemo(() => withoutNestedHarnessRows(mergedSessions, nestedKeys), [mergedSessions, nestedKeys]);
  // The chats drawn nested are gone from the flat list, so the days they were active would lose their headings: their
  // newest activity counts for the row they hang under (`groupByDay`, below).
  const nestedActivity = useMemo(() => latestNestedActivity(mergedSessions, nestedKeys), [mergedSessions, nestedKeys]);
  const folderStats = useMemo(
    () => projectOrganisation
      ? aggregateFolderStats(folders.folders, directFolderStats)
      : {},
    [directFolderStats, folders.folders, projectOrganisation],
  );
  // The chip counts them, and their rows are out of sight. A dot and no number: the folders' own counts messages.
  const unreadInHiddenFolders = countsUnread && folders.foldersHidden && Object.values(directFolderStats).some((stats) => stats.unreadCount > 0);
  // When the chat surface has scoped us to one agent, label the recent group
  // with that agent's name so it's clear why the list is filtered. Off the
  // chat surface (selectedAgentId null) we drop the suffix entirely.
  const filterAgent = useMemo(
    () => sidebarAgents.find((agent) => agent.id === projectSelectedAgentId),
    [sidebarAgents, projectSelectedAgentId],
  );
  const filterAgentName = projectSelectedAgentId
    ? filterAgent?.name || projectSelectedAgentId
    : null;

  // A project switch can leave the previous project's agent in the shared
  // session scope. Render from the validated selection immediately, then
  // clean the stale value after the authoritative membership lookup settles.
  // A route that carries its own scope intent is separate immediate intent and
  // must not clear the persisted selection: an agent route while its agent is
  // still resolving, or the all-agents page, whose null scope is deliberate.
  useEffect(() => {
    // The panel's scope is its own and never the shared selection, so it must
    // not rewrite the selection either.
    if (sidekick || routeScopeIntent.kind !== "none" || !agentsReady || !selectedAgentId || projectSelectedAgentId) return;
    setSelectedAgentId(sidebarAgents.some((agent) => agent.id === "main") ? "main" : null);
  }, [agentsReady, sidekick, sidebarAgents, projectSelectedAgentId, routeScopeIntent.kind, selectedAgentId, setSelectedAgentId]);

  const hasTopContent = Boolean(topContent);
  const { open: pickingAgent, setOpen: setPickingAgent, panelRef: agentPickerRef } = useAgentPickerOpen();
  const listScroll = useChatListScroll({
    scrollRef,
    activeKey,
    pickingAgent,
    ...(hasTopContent ? {
      getTopTarget: () => {
        const scroller = scrollRef.current;
        const above = scroller?.querySelector<HTMLElement>("[data-sidebar-above-list-top]");
        if (!scroller || !above) return 0;
        return scroller.scrollTop > above.offsetHeight ? above.offsetHeight : 0;
      },
    } : {}),
  });
  const setChatFilter = useCallback((next: SidebarFilter) => {
    if (sidebarFilterScopeKey(chatFilter) !== sidebarFilterScopeKey(next)) {
      listScroll.resetToTop();
    }
    writePersistedSidebarFilter(next);
    setChatFilterState(next);
  }, [chatFilter, listScroll]);
  const pendingAgentFocusRef = useRef<AgentFocusTarget | null>(null);
  // The panel has no chips, so it asks for no count.
  const unreadChats = useUnreadChats(projectSelectedAgentId, !sidekick && agentScope.ready);
  const unreadChatCount = unreadChats && (sidebarAllProjects ? unreadChats.all : unreadChats.byProject[lastProjectId] ?? 0);
  // Clicking anything in the nav above collapses the picker back to the chat
  // list: navigations via the route, non-navigating interactions (menu
  // section toggles, New-chat-on-blank-chat) via the menuPulse counter.
  useEffect(() => {
    setPickingAgent(false);
  }, [location.pathname, menuPulse, setPickingAgent]);
  useLayoutEffect(() => {
    const target = pendingAgentFocusRef.current;
    if (!target || pickingAgent) return;
    pendingAgentFocusRef.current = null;
    focusAfterAgentChange(listRef.current, target);
  }, [pickingAgent, projectSelectedAgentId, filterAgentName]);
  const scopeLabel = !agentsReady ? "Loading agents..." : projectSelectedAgentId ? filterAgentName : "All agents";
  const { usage } = useAgentUsage();
  const rankedAgents = useMemo(
    () => agentsReady ? rankAgentsByUsage(sidebarAgents, usage, ["main", "general", "passthrough"]) : [],
    [agentsReady, sidebarAgents, usage],
  );
  const pickAgent = useCallback((id: string | null, from: "picker" | "chip" = "picker") => {
    pendingAgentFocusRef.current = from === "chip" ? "dropped-agent" : id !== null ? "picked-agent" : "all-agents";
    // A pick is a nav interaction too: collapse any open menu section above.
    onPickerActivity?.();
    if (id !== projectSelectedAgentId) {
      listScroll.resetToTop();
    }
    setSelectedAgentId(id);
    setPickingAgent(false);
    // On a blank chat, picking a chat-capable agent also swaps who the composer
    // writes to. Read-only agents such as Engram only scope the transcript list.
    // deep-link the agent and let Index's /chat/<agent-id> effect select it
    // (main canonicalises back to bare /chat there). Agent-detail pages mirror
    // the same selection into their route. With a session open, or on any
    // ordinary page, the pick only scopes this list and never tears down the
    // current content. "All agents" clears an agent-specific blank-chat URL
    // so that stale route intent cannot immediately select that agent again.
    const agentPagePath = agentPagePathForSelection(location.pathname, id);
    if (agentPagePath) {
      navigate(agentPagePath, { replace: true });
    } else if (isNewChatPath(location.pathname) && (id === null || canChatWithAgent(id))) {
      navigate(newChatPathForSelection(id), { replace: true });
    }
  }, [listScroll, location.pathname, navigate, onPickerActivity, projectSelectedAgentId, setPickingAgent, setSelectedAgentId]);

  // No crossfade on scope change any more: useSidebarSessions seeds the new
  // scope's rows (cached, else empty) DURING the switch render, so the old
  // scope's rows can never paint under the new heading -- the case the old
  // fade-out-wait-fade-in existed to hide. A cached scope swaps instantly; a
  // cold one shows an empty list until its first fetch lands.

  // Track in-flight pin/unpin/hide/delete for spinner feedback. Shared across
  // all of them, so it stays here rather than inside the pinning hook.
  const [busyKeys, setBusyKeys] = useState<Set<string>>(new Set());
  /** The chat whose picture is being changed. */
  const [pictureChat, setPictureChat] = useState<TaggedSessionRow | null>(null);

  const allServerPinnedKeys = useMemo(
    () => new Set(pinned.map((session) => session.key)),
    [pinned],
  );
  const availableSessionsRef = useRef(new Map<string, TaggedSessionRow>());
  const {
    pinnedKeys,
    effectivePinnedKeys,
    pinnedSessions,
    pinChats,
    unpinChats,
  } = useChatPinning({
    serverPinnedSessions: heldPinned,
    allServerPinnedKeys,
    sessions,
    pinnedOrder: folders.pinnedOrder,
    availableSessionsRef,
    refetch,
    setBusyKeys,
  });

  // The order to save keeps the pins that the Unread chip hides where they are.
  const pinKeysInOrder = useMemo(
    () => (countsUnread ? orderRowsByKeys(pinned, folders.pinnedOrder) : pinnedSessions).map((session) => session.key),
    [countsUnread, folders.pinnedOrder, pinned, pinnedSessions],
  );

  const visiblePins = useMemo(
    () => !projectOrganisation || folders.pinnedMode === "minimized"
      ? []
      : folders.pinnedMode === "expanded"
        ? pinnedSessions
        : pinnedSessions.slice(0, PINS_DEFAULT),
    [folders.pinnedMode, pinnedSessions, projectOrganisation],
  );
  const visiblePinKeys = useMemo(
    () => new Set(visiblePins.map((session) => session.key)),
    [visiblePins],
  );

  // Visible pins stay in Pinned only; pinned chats hidden by the 6-row cutoff
  // (or while Pinned is Hidden) remain in Recent by latest activity, with
  // their pin icon, and Pinned still wins over folder placement. The pure
  // partition also deduplicates rows returned by overlapping prefetch pages.
  const organisedSessions = useMemo(
    () => partitionOrganisedSidebarSessions(
      sessions,
      effectivePinnedKeys,
      folders.folderOf,
      projectOrganisation,
      visiblePinKeys,
    ),
    [effectivePinnedKeys, folders.folderOf, projectOrganisation, sessions, visiblePinKeys],
  );
  const rowsByFolder = useHeld(organisedSessions.rowsByFolder, holding, (shown, live) => holdFolderRows(shown, live, knownKeysRef.current));
  const recentRows = useHeld(organisedSessions.recent, holding, (shown, live) => holdRows(shown, live, knownKeysRef.current, true));
  useLayoutEffect(() => {
    const rows = holding ? [...heldPinned, ...recentRows, ...[...rowsByFolder.values()].flat()] : [...shownPins, ...mergedSessions];
    knownKeysRef.current = new Set([...(keepsLeftRows ? knownKeysRef.current : []), ...rows.map((row) => row.key)]);
  }, [heldPinned, holding, keepsLeftRows, mergedSessions, recentRows, rowsByFolder, shownPins]);
  // Where the open chat's team slides open (sidebarTeamAnchor): the root's
  // row, a stand-in for it, or the open chat's own row. By the rows as they are held: a root whose row still waits has
  // none to hang the team under, and keeps its stand-in.
  const listedKeys = useMemo(
    () => new Set([...recentRows, ...[...rowsByFolder.values()].flat(), ...pinnedSessions].map((session) => session.key.toLowerCase())),
    [pinnedSessions, recentRows, rowsByFolder],
  );
  const teamAnchor = useMemo(
    () => sidebarTeamAnchor(activeKey, activeTeam, listedKeys),
    [activeKey, activeTeam, listedKeys],
  );
  const standInRoot = teamAnchor.standIn;
  // The team knows neither its picture nor its last reply, and the list has not loaded it.
  const standInRow = useSearchedChatRows(
    standInRoot ? [standInRoot.key] : [],
    !sidekick,
    sidebarFilterRequest(chatFilter).participated === true,
  ).get(standInRoot?.key ?? "");
  const parentStandIn = useMemo((): TaggedSessionRow | null => {
    if (!standInRoot) return null;
    return {
      key: standInRoot.key,
      kind: "direct",
      label: standInRoot.displayName?.trim() || standInRoot.label?.trim() || undefined,
      agentId: standInRoot.agentId,
      updatedAt: standInRoot.lastActiveAt ? Date.parse(standInRoot.lastActiveAt) : null,
      isPinned: false,
      unread: false,
      unreadAgentCount: 0,
      pinLabel: null,
      ...(standInRoot.acp ? { harness: standInRoot.acp.agent } : {}),
      lastReply: standInRow?.lastReply,
      avatarKind: standInRow?.avatarKind,
      avatarValue: standInRow?.avatarValue,
      agentCount: standInRow?.agentCount,
    };
  }, [standInRoot, standInRow]);
  const teamAnchorKey = teamAnchor.anchorKey;
  const teamParentKey = teamAnchor.parentKey;
  // The day groups: the row the nested chats hang under groups by their activity too, and a stand-in for the open
  // helper's parent joins the group of its own day, not the first group whatever its day.
  const liveDayActivity = useMemo(
    () => teamAnchorKey && nestedActivity !== null ? new Map([[teamAnchorKey, nestedActivity]]) : undefined,
    [nestedActivity, teamAnchorKey],
  );
  const dayActivity = useHeld(liveDayActivity, holding, (shown, live) => (
    shown && live && [...live.keys()].every((key) => shown.has(key)) ? shown : live
  ));
  const groups = useMemo(
    () => groupByDay(recentRows, { activity: dayActivity, standIn: parentStandIn }),
    [dayActivity, parentStandIn, recentRows],
  );
  // Clicking the open lead's own row folds its helper list away and clicking
  // it again brings the list back, instead of re-opening the chat already on
  // screen (operator, 2026-09-16). Only that row folds: the helper list under
  // a stand-in row belongs to a chat that is not open, so that row navigates
  // as it always did. The fold clears whenever the open chat changes.
  const leadHelperCount = teamParentKey === null && activeTeam
    ? activeTeam.helpers.active.length + activeTeam.helpers.moreCount
    : 0;
  const leadFolds = togglesLeadHelpers(activeKey ?? "", {
    activeKey,
    anchorKey: teamAnchorKey,
    helperCount: leadHelperCount,
  });
  const helpersCollapsed = leadFolds && !!activeKey && helperCollapse.isCollapsed(activeKey);
  const activeFolderId = useMemo(() => {
    if (!activeKey) return null;
    const activeRow = [...sessions, ...pinnedSessions].find(
      (session) => session.key.toLowerCase() === activeKey,
    );
    if (activeRow) return folders.folderOf(activeRow.key, activeRow.projectId);
    // The open chat's row is usually NOT loaded: the runtime keeps foldered
    // chats out of Recent, only the first ten folders prefetch, and a collapsed
    // folder never pages in. Requiring a row therefore lost the "this folder
    // holds the chat you are reading" highlight for everything below the tenth
    // folder. The assignment map still knows, and in All projects its value
    // already carries the owning project.
    const assignedKey = Object.keys(folders.assign).find(
      (sessionKey) => sessionKey.toLowerCase() === activeKey,
    );
    const folderId = assignedKey ? folders.assign[assignedKey] : null;
    return folderId && folders.folders.some((folder) => folder.id === folderId)
      ? folderId
      : null;
  }, [activeKey, folders, pinnedSessions, sessions]);

  const nextPinnedMode = nextPinnedDisplayMode(
    folders.pinnedMode,
    pinnedSessions.length > PINS_DEFAULT,
  );
  const pinnedModeLabel = folders.pinnedMode === "expanded"
    ? "All"
    : folders.pinnedMode === "minimized"
      ? "Hidden"
      : "Show";
  const visibleFolderSessions = useMemo(
    () => !projectOrganisation || folders.foldersHidden
      ? []
      : visibleFolderIds(folders.folders)
        .flatMap((folderId) => rowsByFolder.get(folderId) ?? []),
    [folders.folders, folders.foldersHidden, projectOrganisation, rowsByFolder],
  );
  // Visual order: pins, then folders, then the day groups. Foldered rows must
  // stay in here or multi-select and range selection would skip them. Only
  // expanded folder rows belong in the range because collapsed chats are not
  // visible to the operator.
  const displayedSessions = useMemo(
    () => [
      ...visiblePins,
      ...visibleFolderSessions,
      ...groups.flatMap((group) => group.sessions),
    ],
    [groups, visibleFolderSessions, visiblePins],
  );
  const displayedSessionsByKey = useMemo(
    () => new Map(displayedSessions.map((session) => [session.key, session])),
    [displayedSessions],
  );
  // Keep the full loaded scope separate from visual order. Collapsing a folder
  // hides its rows but must not discard their selection.
  const availableSessionsByKey = useMemo(
    () => new Map(
      [...sessions, ...pinnedSessions].map((session) => [session.key, session]),
    ),
    [pinnedSessions, sessions],
  );
  const availableSessionKeys = useMemo(
    () => new Set(availableSessionsByKey.keys()),
    [availableSessionsByKey],
  );
  // Handed to useChatPinning, which runs above this line but only reads the map
  // inside its click handlers.
  availableSessionsRef.current = availableSessionsByKey;
  // Chats with a live telephone call, published by the open chat's transcript.
  const liveCallKeys = useLiveTelephoneCallKeys();
  const needsYouKeys = useChatsNeedingYou();
  // From every agent there is: `agents` holds the project's own, and a chat can be with one that has left the project.
  const allAgents = useAgentsMonitor().data?.agents;
  const agentNames = useMemo(() => new Map((allAgents ?? []).map((agent) => [agent.id, agent.name || agent.id])), [allAgents]);
  const agentNameOf = useCallback((agentId: string | undefined) => (agentId ? agentNames.get(agentId) : undefined), [agentNames]);
  const activeKeyLookup = useMemo(
    () => new Set([...activeSessionKeys].map((key) => key.toLowerCase())),
    [activeSessionKeys],
  );
  const deleteCancelRequestedRef = useRef(false);
  const {
    selectionOrder,
    selectionAnchorRef,
    clearSelection,
    setChatSelected,
    beginSelectionDrag,
    continueSelectionDrag,
    clickSelection,
    beginSelectionLongPress,
    moveSelectionLongPress,
    takeLongPressContextMenu,
    takeLongPressClick,
  } = useChatSelectionGestures({
    displayedSessions,
    displayedSessionsByKey,
    activeKeyLookup,
    availableSessionKeys,
    scopeIdentity: interactionScopeKey,
    selectionMode,
    selectionBusyAction,
    setSelectedKeys,
    setSelectionMode,
    setDraggedChatKeys,
    setDeleteSelectionOpen,
  });

  // Stops a context-menu-dismissing click from also opening the session
  // under the cursor (same guard as WorkspaceEntry's menuClosedAtRef).
  const menuClosedAtRef = useRef(0);
  const cancelScheduledOpenRef = useRef<(() => void) | null>(null);
  const scheduledOpenKeyRef = useRef<string | null>(null);
  useEffect(() => () => {
    cancelScheduledOpenRef.current?.();
    cancelScheduledOpenRef.current = null;
    scheduledOpenKeyRef.current = null;
    finishSidebarNavigation();
  }, []);

  const openSession = (key: string, target: HTMLElement) => {
    if (Date.now() - menuClosedAtRef.current < 200) return;
    requestChatProjectAdoption(key);
    // The open lead, clicked again: fold its helpers rather than navigate to
    // the chat that is already here.
    if (togglesLeadHelpers(key, { activeKey, anchorKey: teamAnchorKey, helperCount: leadHelperCount })) {
      helperCollapse.toggle(key);
      return;
    }
    const finishOpen = () => {
      if (scheduledOpenKeyRef.current === key) {
        cancelScheduledOpenRef.current = null;
        scheduledOpenKeyRef.current = null;
      }
      markReadLocal(key);
      markFolderReadLocal(key);
      void continueSession(key);
      // On the panel's own route, or the route guard would only have to put
      // a `/chat/...` entry back there (SidekickRouteGuard).
      if (sidekick) sidekick.onOpen(key);
      else pushSidebarChatHistoryEntry(navigate, key);
      // Tell the parent shell we've navigated so it can dismiss any
      // overlay it's hosting us inside. On desktop the prop is unset
      // and this is a no-op; in the phone drawer the parent passes its
      // close callback so the chat isn't hidden behind navigation.
      onNavigate?.();
    };

    if (
      cancelScheduledOpenRef.current &&
      scheduledOpenKeyRef.current?.toLowerCase() === key.toLowerCase()
    ) {
      return;
    }
    if (cancelScheduledOpenRef.current) {
      cancelScheduledOpenRef.current();
      cancelScheduledOpenRef.current = null;
      scheduledOpenKeyRef.current = null;
      finishSidebarNavigation();
    }
    if (key.toLowerCase() === activeKey) {
      finishOpen();
      return;
    }

    beginSidebarChatNavigation(target);
    const cancelEarlyOpen = beginEarlyChatOpen(gw, key);
    // Let the browser paint the selected row and blank chat pane before React
    // starts the comparatively expensive routed chat-tree commit. The atomic
    // transcript open runs during that frame and transfers to useChatSync.
    const cancelAfterPaint = afterNextPaint(finishOpen);
    scheduledOpenKeyRef.current = key;
    cancelScheduledOpenRef.current = () => {
      cancelAfterPaint();
      cancelEarlyOpen?.();
      if (scheduledOpenKeyRef.current === key) {
        scheduledOpenKeyRef.current = null;
      }
    };
  };

  const handlePin = (key: string) => {
    folders.setPinnedOrder([
      key,
      ...pinKeysInOrder,
      ...folders.pinnedOrder,
    ]);
    void pinChats([key]);
  };

  const handleUnpin = (key: string) => {
    void unpinChats([key]);
  };

  const handleHide = (key: string) => {
    setBusyKeys((previous) => new Set(previous).add(key));
    void gw.request("session_index.archive", { sessionKey: key }).then((response) => {
      if (!response.ok) {
        throw new Error(response.error?.message || "Could not hide chat");
      }
      toast.success("Chat hidden from the sidebar");
    }).catch((error: unknown) => {
      toast.error(errorMessage(error, "The chat could not be hidden."));
    }).finally(() => {
      setBusyKeys((previous) => {
        const next = new Set(previous);
        next.delete(key);
        return next;
      });
    });
  };

  const selectedChats = useMemo<ChatTrashCandidate[]>(
    () => [...selectedKeys].flatMap((key) => {
      const session = availableSessionsByKey.get(key);
      if (!session) return [];
      return [{
        sessionKey: session.key,
        agentId: session.agentId,
        title: displayTitle(sessionTitle(session)),
      }];
    }),
    [availableSessionsByKey, selectedKeys],
  );
  const scopedChatsForKeys = useCallback((
    sessionKeys: Iterable<string>,
  ): ScopedChatFolderAssignment[] => [...sessionKeys].flatMap((sessionKey) => {
    const session = availableSessionsByKey.get(sessionKey);
    const projectId = session?.projectId ?? (!projectsEnabled ? lastProjectId : undefined);
    return projectId ? [{ sessionKey, projectId }] : [];
  }), [availableSessionsByKey, lastProjectId, projectsEnabled]);
  const selectedFolderProjectId = useMemo(() => {
    if (!allProjectOrganisation) return lastProjectId;
    const projectIds = new Set(scopedChatsForKeys(selectedKeys).map((chat) => chat.projectId));
    return projectIds.size === 1 ? [...projectIds][0] : null;
  }, [allProjectOrganisation, lastProjectId, scopedChatsForKeys, selectedKeys]);
  const selectedFolderId = useMemo<string | null | undefined>(() => {
    if (!projectOrganisation || !selectedFolderProjectId) return undefined;
    const keys = [...selectedKeys];
    if (keys.length === 0) return undefined;
    const firstSession = availableSessionsByKey.get(keys[0]);
    if (!firstSession) return undefined;
    const firstFolderId = folders.folderOf(firstSession.key, firstSession.projectId);
    return keys.every((key) => {
      const session = availableSessionsByKey.get(key);
      return !!session && folders.folderOf(session.key, session.projectId) === firstFolderId;
    })
      ? firstFolderId
      : undefined;
  }, [availableSessionsByKey, folders, projectOrganisation, selectedFolderProjectId, selectedKeys]);
  const selectionFolders = allProjectOrganisation && selectedFolderProjectId
    ? allProjectFolders.foldersForProject(selectedFolderProjectId)
    : folders.folders;
  const bulkFolders = useMemo(() => ({
    assignChats: (keys: ReadonlySet<string>, folderId: string | null) => {
      if (!allProjectOrganisation) {
        folders.assignChats(keys, folderId);
        return;
      }
      if (!selectedFolderProjectId) return;
      const destination = folderId ? chatFolderRef(folderId) : null;
      if (destination && destination.projectId !== selectedFolderProjectId) return;
      const chats = scopedChatsForKeys(keys);
      if (chats.length !== keys.size || chats.some(
        (chat) => chat.projectId !== selectedFolderProjectId,
      )) return;
      allProjectFolders.assignScopedChats(chats, folderId);
    },
    createFolder: (name: string, keys: string[]) => {
      if (!allProjectOrganisation) return folders.createFolder(name, keys);
      if (!selectedFolderProjectId) return null;
      const chats = scopedChatsForKeys(keys);
      if (chats.length !== keys.length || chats.some(
        (chat) => chat.projectId !== selectedFolderProjectId,
      )) return null;
      return allProjectFolders.createFolderInProject(
        selectedFolderProjectId,
        name,
        keys,
      );
    },
  }), [
    allProjectFolders,
    allProjectOrganisation,
    folders,
    scopedChatsForKeys,
    selectedFolderProjectId,
  ]);
  const {
    moveSelectionToFolder,
    createFolderForSelection,
    beginSelectionMode,
    hideSelection,
    moveSelection,
    moveChatToProject,
    runDeleteSelection,
  } = useChatBulkActions({
    folders: bulkFolders,
    selectedKeys,
    setSelectedKeys,
    selectedChats,
    clearSelection,
    setSelectionMode,
    setSelectionBusyAction,
    selectionAnchorRef,
    setPickingAgent,
    setBusyKeys,
    refreshActiveSessionKeys,
    refetch,
    removeRecentLocal,
    removeFolderLocal,
    setDeleteSelectionOpen,
    setDeleteProgress,
    deleteCancelRequestedRef,
    activeKey,
    resetChat,
    onNavigate,
  });

  // The current project is left out of the move pickers, which keeps its
  // parents and sub-projects in place in the tree (excludeIds).
  const moveExcludeIds = useMemo(() => [lastProjectId], [lastProjectId]);
  const hasDestinationProject = projects.some((project) => project.id !== lastProjectId);
  const selectionActions = useMemo<RowAction[]>(() => {
    const noSelection = selectedKeys.size === 0;
    const busy = selectionBusyAction !== null;
    return [
      {
        key: "hide-selection",
        label: "Hide All",
        icon: Archive,
        disabled: noSelection || busy,
        onSelect: () => { void hideSelection(); },
      },
      ...(projectOrganisation && selectedFolderProjectId ? [{
        key: "move-folder-selection",
        label: "Move to folder…",
        icon: Folder,
        disabled: noSelection || busy,
        submenuClassName: "z-[70] w-72 max-w-[calc(100vw-1rem)] p-0",
        submenuArrow: true,
        submenu: (closeMenu: () => void) => (
          <FolderPickerPanel
            folders={selectionFolders}
            value={selectedFolderId}
            onChange={moveSelectionToFolder}
            onCreate={createFolderForSelection}
            onRequestClose={closeMenu}
          />
        ),
      }] : []),
      {
        key: "move-selection",
        label: "Move to project…",
        icon: FolderInput,
        disabled: noSelection || busy || !projectsEnabled || !hasDestinationProject,
        hint: projectsEnabled && !hasDestinationProject ? "No destination" : undefined,
        submenuClassName: "z-[70] w-72 max-w-[calc(100vw-1rem)] p-0",
        submenuArrow: true,
        submenu: (closeMenu) => (
          <ProjectPickerPanel
            projects={projects}
            excludeIds={moveExcludeIds}
            onChange={(projectId) => { void moveSelection(projectId); }}
            onRequestClose={closeMenu}
            phoneRows="drawer"
          />
        ),
      },
      {
        key: "delete-selection",
        label: "Delete selection…",
        icon: Trash2,
        destructive: true,
        separatorBefore: true,
        disabled: noSelection || busy,
        onSelect: () => setDeleteSelectionOpen(true),
      },
      {
        key: "cancel-selection",
        label: "Cancel selection",
        icon: X,
        separatorBefore: true,
        disabled: busy,
        onSelect: clearSelection,
      },
    ];
  }, [
    clearSelection,
    createFolderForSelection,
    hasDestinationProject,
    moveExcludeIds,
    projects,
    selectionFolders,
    hideSelection,
    moveSelection,
    moveSelectionToFolder,
    projectOrganisation,
    selectedFolderProjectId,
    projectsEnabled,
    selectedFolderId,
    selectedKeys.size,
    selectionBusyAction,
  ]);

  const [deleteTarget, setDeleteTarget] = useState<{
    key: string;
    title: string;
    sessionId?: string;
    agentId?: string;
  } | null>(null);

  const confirmDelete = () => {
    if (!deleteTarget) return;
    const { key, agentId } = deleteTarget;
    setDeleteTarget(null);
    setBusyKeys((previous) => new Set(previous).add(key));
    void moveChatToTrash(gw, key).then(() => {
      toast.success("Chat moved to Trash");
      refetch();
      if (key.toLowerCase() === activeKey) {
        resetChat(agentId);
        navigate(agentId && agentId !== "main" ? `/chat/${agentId}` : "/chat", { replace: true });
        onNavigate?.();
      }
    }).catch((error: unknown) => {
      showPersistentTrashError(
        errorMessage(error, "The chat could not be moved to Trash."),
      );
    }).finally(() => {
      setBusyKeys((previous) => {
        const next = new Set(previous);
        next.delete(key);
        return next;
      });
    });
  };

  const confirmPermanentDelete = () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    setDeleteTarget(null);
    setBusyKeys((previous) => new Set(previous).add(target.key));
    void permanentlyDeleteChat(gw, {
      sessionKey: target.key,
      sessionId: target.sessionId,
    }).then(() => {
      toast.success("Chat permanently deleted");
      refetch();
      if (target.key.toLowerCase() === activeKey) {
        resetChat(target.agentId);
        navigate(target.agentId && target.agentId !== "main" ? `/chat/${target.agentId}` : "/chat", { replace: true });
        onNavigate?.();
      }
    }).catch((error: unknown) => {
      showPersistentTrashError(
        errorMessage(error, "The chat could not be permanently deleted."),
      );
    }).finally(() => {
      setBusyKeys((previous) => {
        const next = new Set(previous);
        next.delete(target.key);
        return next;
      });
    });
  };

  const handleFork = (key: string) => {
    setBusyKeys((prev) => new Set(prev).add(key));
    void forkSession(key).then((result) => {
      refetch();
      void continueSession(result.sessionKey);
      navigate(`/chat/${result.sessionKey.split(":").join("/")}`, { replace: true });
      onNavigate?.();
    }).finally(() => {
      setBusyKeys((prev) => { const next = new Set(prev); next.delete(key); return next; });
    });
  };

  // Inline rename. The controller owns the menu-close focus-race guard, so a
  // rename opened from the row menu can no longer be blurred shut before the
  // first keystroke lands (it used to commit the unchanged title immediately).
  const rename = useInlineRename<string>((key, title) => {
    void gw.request("sessions.title.set", { sessionKey: key, title }).then((response) => {
      // Patch the canonical title in place: refetch only refreshes Recent and
      // pinned rows, and the event-stream patch lags a poll interval behind.
      const payload = response.ok && response.payload
        ? response.payload as { title?: string | null }
        : undefined;
      if (payload && payload.title !== undefined) {
        patchTitleLocal(key, payload.title);
        patchFolderTitleLocal(key, payload.title);
      }
      refetch();
    });
  });

  const onMenuAction = (action: SessionMenuAction, key: string, isPinned: boolean, title: string) => {
    switch (action) {
      case "select": void beginSelectionMode(key); break;
      case "pin": handlePin(key); break;
      case "unpin": handleUnpin(key); break;
      case "rename": rename.begin(key, title); break;
      case "picture":
        if (canChangePicture) setPictureChat(availableSessionsByKey.get(key) ?? (parentStandIn?.key === key ? parentStandIn : null));
        break;
      case "fork": handleFork(key); break;
      case "hide": handleHide(key); break;
      case "delete": {
        const session = sessions.find((row) => row.key === key) ?? pinned.find((row) => row.key === key);
        setDeleteTarget({
          key,
          title,
          sessionId: session?.sessionId,
          agentId: session?.agentId,
        });
        break;
      }
    }
  };

  // Sticky-header push fade. When the next day group's header pushes the
  // current stuck one up past the container top, the outgoing header's text
  // stays visible sliding over the top strip of the list -- an ugly artefact.
  // Fade the header's CHILDREN out in proportion to how far it's been pushed
  // (via a CSS var read by the `[&>*]:opacity-...` class on each header) while
  // keeping the header's own opaque bg-sidebar, so the outgoing strip reads as
  // blank space sliding under a cover. The bg must stay: the Pinned header is a
  // direct child of the scroll content so it sticks for the whole scroll and
  // sits beneath every later header -- a transparent outgoing strip would let
  // it peek through mid-swap. Direct style writes (no re-render), paint-only.

  // A chat dragged to a folder that is off screen: the list scrolls when the pointer nears its top or bottom edge (#39).
  useDragEdgeScroll(scrollRef, draggedChatKeys.length > 0);
  // While the chat search holds the list's place the scroller holds only the results, so its foot is no sign that
  // the list wants its next page.
  const searchOpenRef = useRef(false);
  const handleSearchOpenChange = useCallback((open: boolean) => {
    searchOpenRef.current = open;
    listScroll.onSearchOpenChange(open);
    onSearchOpenChange?.(open);
  }, [listScroll, onSearchOpenChange]);
  useOpenRowInView({
    scrollRef,
    loading,
    openKey: activeKey,
    onScrolled: listScroll.noteScroll,
  });
  const updateHeaderPushFade = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const listTopHeight = hasTopContent
      ? (el.querySelector<HTMLElement>("[data-sidebar-list-top]")?.getBoundingClientRect().height ?? 0)
      : 0;
    const stickyTop = el.getBoundingClientRect().top + listTopHeight + (selectionMode ? 44 : 0);
    el.querySelectorAll<HTMLElement>("[data-push-header]").forEach((h) => {
      const r = h.getBoundingClientRect();
      const push = stickyTop - r.top; // >0 once the header is being pushed out
      const fade = push <= 0 ? 1 : Math.max(0, 1 - push / Math.max(1, r.height * 0.6));
      h.style.setProperty("--push-fade", String(fade));
      // A pushed header's (invisible) button shouldn't swallow clicks.
      h.style.pointerEvents = fade < 1 ? "none" : "";
    });
  }, [hasTopContent, selectionMode]);
  // Keep sticky group headers and selection controls aligned below the sticky search/filter header in Compact Sidebar.
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    if (!hasTopContent) {
      scroller.style.removeProperty("--sidebar-list-top-h");
      return;
    }
    const listTop = scroller.querySelector<HTMLElement>("[data-sidebar-list-top]");
    if (!listTop) return;
    const sync = () => {
      scroller.style.setProperty("--sidebar-list-top-h", `${Math.round(listTop.getBoundingClientRect().height)}px`);
      updateHeaderPushFade();
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(sync);
    observer.observe(listTop);
    return () => observer.disconnect();
  }, [hasTopContent, initialLoading, updateHeaderPushFade]);
  // Re-evaluate when the list content changes (headers move without a scroll).
  useEffect(() => {
    updateHeaderPushFade();
  }, [
    updateHeaderPushFade,
    groups,
    visibleFolderSessions,
    visiblePins,
    folders.foldersHidden,
    pickingAgent,
    selectionMode,
  ]);

  // "Mark all read" clears exactly the scope the sidebar is showing: the
  // selected project (or every project), narrowed to the selected agent, and
  // to the chat kinds the cog menu's Chats option is showing (Lead, Helpers,
  // Scheduled runs and so on; All sends no kinds). Marking read what the
  // person cannot see under their filter is how a helper thread lost its
  // unread mark from the Lead view. The dry run gives the confirmation a real
  // number rather than a guess, and the scope-level read event refreshes the
  // list without a refetch per chat. These sit above the initial-loading
  // return with every other hook: below it they would be skipped on the first
  // render and change the hook order.
  const markAllReadScope = useMemo(() => {
    const { kinds, participated } = sidebarFilterRequest(chatFilter);
    return {
      projectId: sidebarAllProjects ? undefined : (lastProjectId ?? undefined),
      agentId: projectSelectedAgentId ?? undefined,
      ...(kinds ? { kinds } : {}),
      ...(participated ? { participated: true } : {}),
    };
  }, [sidebarAllProjects, lastProjectId, projectSelectedAgentId, chatFilter]);
  const markAllReadFilterLabel = sidebarFilterSummary({ ...chatFilter, status: "any" });

  // While the cog menu is open its button carries the count for the current
  // selection, refreshed whenever the selection (or the project or agent
  // scope) changes underneath it. A stale answer that lands after a newer
  // request is dropped.
  useEffect(() => {
    if (!filterMenuOpen) {
      setFilterUnreadCount(null);
      return;
    }
    let cancelled = false;
    void gw.request("session_index.mark_all_read", { ...markAllReadScope, dryRun: true })
      .then((response) => {
        if (cancelled || !response.ok) return;
        setFilterUnreadCount(Number((response.payload as { count?: number } | undefined)?.count ?? 0));
      })
      .catch(() => {
        // The button falls back to its plain label; the click still counts.
      });
    return () => { cancelled = true; };
  }, [gw, filterMenuOpen, markAllReadScope]);

  const requestMarkAllRead = useCallback(() => {
    setMarkAllReadBusy(true);
    void gw.request("session_index.mark_all_read", { ...markAllReadScope, dryRun: true })
      .then((response) => {
        if (!response.ok) {
          throw new Error(response.error?.message || "Could not count the unread chats");
        }
        const count = Number((response.payload as { count?: number } | undefined)?.count ?? 0);
        if (count === 0) {
          toast.success("Nothing unread here");
          return;
        }
        setMarkAllReadCount(count);
      })
      .catch((error: unknown) => {
        toast.error(errorMessage(error, "The unread chats could not be counted."));
      })
      .finally(() => setMarkAllReadBusy(false));
  }, [gw, markAllReadScope]);

  const confirmMarkAllRead = useCallback(() => {
    setMarkAllReadBusy(true);
    void gw.request("session_index.mark_all_read", markAllReadScope)
      .then((response) => {
        if (!response.ok) {
          throw new Error(response.error?.message || "Could not mark the chats read");
        }
        const count = Number((response.payload as { count?: number } | undefined)?.count ?? 0);
        toast.success(count === 1 ? "1 chat marked read" : `${count} chats marked read`);
        setMarkAllReadCount(null);
        setFilterUnreadCount(0);
      })
      .catch((error: unknown) => {
        toast.error(errorMessage(error, "The chats could not be marked read."));
      })
      .finally(() => setMarkAllReadBusy(false));
  }, [gw, markAllReadScope]);

  if (initialLoading) {
    // Keep the nav (topContent) or the ribbon's top row visible while the first chat fetch is in
    // flight -- only the list area below it stays blank.
    return (
      <div className="flex-1 min-h-0 flex flex-col">
        {topRowEnd ? (
          <div data-sidebar-search-row="" className="flex h-[52px] shrink-0 items-center justify-end bg-sidebar pl-[46px] pr-2">
            {topRowEnd}
          </div>
        ) : null}
        <div className="flex-1 min-h-0 overflow-y-auto scrollbar-none bg-sidebar">{topContent}</div>
      </div>
    );
  }

  const filterMenu = (
    <SidebarFilterMenu
      placement={sidekick ? "heading" : "search-box"}
      agent={sidekick ? undefined : {
        label: scopeLabel,
        disabled: !agentsReady || selectionMode,
        onOpenList: () => {
          // Opening the list collapses any open nav menu section (the pulse handles the reverse).
          onPickerActivity?.();
          listScroll.beforeOpenAgentPicker();
          setPickingAgent(true);
        },
      }}
      filter={chatFilter}
      onChange={setChatFilter}
      onMarkAllRead={requestMarkAllRead}
      markAllReadBusy={markAllReadBusy}
      unreadCount={filterUnreadCount}
      onOpenChange={setFilterMenuOpen}
    />
  );

  const folderActionFor = (session: TaggedSessionRow): RowAction => {
    const ownerProjectId = session.projectId ?? (!projectsEnabled ? lastProjectId : undefined);
    const currentFolderId = ownerProjectId
      ? folders.folderOf(session.key, ownerProjectId)
      : null;
    const ownerFolders = allProjectOrganisation && ownerProjectId
      ? allProjectFolders.foldersForProject(ownerProjectId)
      : folders.folders;
    return {
      key: "folder-picker",
      label: "Move to folder…",
      icon: Folder,
      disabled: !ownerProjectId,
      hint: ownerProjectId ? undefined : "Project unavailable",
      separatorBefore: true,
      submenuClassName: "z-[70] w-72 max-w-[calc(100vw-1rem)] p-0",
      submenuArrow: true,
      submenu: (closeMenu) => (
        <FolderPickerPanel
          folders={ownerFolders}
          value={currentFolderId}
          onChange={(folderId) => {
            if (allProjectOrganisation && ownerProjectId) {
              allProjectFolders.assignScopedChats(
                [{ sessionKey: session.key, projectId: ownerProjectId }],
                folderId,
              );
            } else {
              folders.assignChat(session.key, folderId);
            }
          }}
          onCreate={(name) => allProjectOrganisation && ownerProjectId
            ? allProjectFolders.createFolderInProject(ownerProjectId, name, session.key)
            : folders.createFolder(name, session.key)}
          onRequestClose={closeMenu}
        />
      ),
    };
  };
  const projectActionFor = (
    session: TaggedSessionRow,
    isRunning: boolean,
  ): RowAction => {
    // The chat's own project is left out, keeping its parents and
    // sub-projects in place in the tree (excludeIds).
    const rowHasDestination = projects.some((project) => project.id !== session.projectId);
    return {
    key: "project-picker",
    label: "Move to project…",
    icon: FolderInput,
    disabled: isRunning || !projectsEnabled || !rowHasDestination,
    hint: isRunning
      ? "Running"
      : projectsEnabled && !rowHasDestination
        ? "No destination"
        : undefined,
    submenuClassName: "z-[70] w-72 max-w-[calc(100vw-1rem)] p-0",
    submenuArrow: true,
    submenu: (closeMenu) => (
      <ProjectPickerPanel
        projects={projects}
        excludeIds={session.projectId ? [session.projectId] : undefined}
        onChange={(projectId) => {
          void moveChatToProject(session.key, projectId);
        }}
        onRequestClose={closeMenu}
        phoneRows="drawer"
      />
    ),
    };
  };
  const movePinnedChat = (
    sessionKey: string,
    targetKey: string,
    position: "before" | "after",
  ) => {
    folders.setPinnedOrder(moveKeysAroundTarget(
      folders.pinnedOrder,
      pinKeysInOrder,
      [sessionKey],
      targetKey,
      position,
    ));
  };
  const pinnedPositionActions = (sessionKey: string): RowAction[] => {
    const index = pinnedSessions.findIndex((session) => session.key === sessionKey);
    return [
      {
        key: "move-pinned-up",
        label: "Move up",
        icon: ArrowUp,
        separatorBefore: true,
        disabled: index <= 0,
        onSelect: () => movePinnedChat(
          sessionKey,
          pinnedSessions[index - 1].key,
          "before",
        ),
      },
      {
        key: "move-pinned-down",
        label: "Move down",
        icon: ArrowDown,
        disabled: index < 0 || index >= pinnedSessions.length - 1,
        onSelect: () => movePinnedChat(
          sessionKey,
          pinnedSessions[index + 1].key,
          "after",
        ),
      },
    ];
  };
  const canDragChat = (sessionKey: string, isSelected: boolean) => (
    projectOrganisation
    && !busyKeys.has(sessionKey)
    && selectionBusyAction === null
    && (!selectionMode || isSelected)
  );
  const beginChatDrag = (
    event: ReactDragEvent<HTMLElement>,
    sessionKey: string,
    title: string,
    isSelected: boolean,
  ) => {
    const chatKeys = selectionMode ? [...selectedKeys] : [sessionKey];
    if (!canDragChat(sessionKey, isSelected) || chatKeys.length === 0) {
      event.preventDefault();
      return;
    }
    setDraggedChatKeys(chatKeys);
    setPinnedDropTarget(null);
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(
      "application/x-player-one-sidebar-chat",
      JSON.stringify(chatKeys),
    );
    event.dataTransfer.setData(
      "text/plain",
      chatKeys.length === 1 ? title : `${chatKeys.length} selected chats`,
    );
  };
  const draggedUnpinnedChatKeys = draggedChatKeys.filter(
    (chatKey) => !effectivePinnedKeys.has(chatKey),
  );

  // One chat row, shared by the day groups and by the folder tree. `padLeft`
  // indents a row nested inside a folder; day-group rows pass nothing.
  // Built once per render and handed to every row (see ChatRow).
  // The team rows under a list row, the same function for the recent list
  // and the pinned section; nothing is drawn above a row (sidebarTeamAnchor).
  // Team rows open a chat through openSession, as the list rows do, so a
  // helper opens as smoothly as any other chat.
  const teamRowsFor = (sessionKey: string, padLeft = 0): ReactNode => {
    if (!activeTeam || !teamAnchorKey || sessionKey.toLowerCase() !== teamAnchorKey) return null;
    return (
      <SidebarTeamRows
        team={activeTeam}
        rootTeam={teamParentKey ? activeRootTeam : undefined}
        leadTeam={teamParentKey ? activeLeadTeam : undefined}
        currentKey={teamParentKey ? activeKey ?? undefined : undefined}
        helpersFolded={helpersCollapsed}
        helpersRevealed={helperCollapse.isRevealed(teamAnchorKey)}
        agents={sidebarAgents}
        oneLine={Boolean(sidekick)}
        indentOffset={padLeft}
        onOpen={openSession}
        onNavigate={onNavigate}
        // "More helpers (N)" reveals the whole list under this lead, in place.
        onShowAllHelpers={() => helperCollapse.reveal(teamAnchorKey)}
      />
    );
  };

  const chatRowContext: ChatRowContext = {
    oneLine: Boolean(sidekick),
    canChangePicture,
    activeKey, parentKey: teamParentKey, activeKeyLookup, liveCallKeys, needsYouKeys, agentNameOf, effectivePinnedKeys, selectedKeys, busyKeys,
    helperToggle: leadFolds && activeKey
      ? { key: activeKey, expanded: !helpersCollapsed, hiddenCount: leadHelperCount }
      : null,
    draggedChatKeys, selectionMode, selectionActions, rename, menuClosedAtRef,
    folderActionFor, projectActionFor, canDragChat, beginChatDrag,
    setDraggedChatKeys, onMenuAction, openSession, beginSelectionMode,
    selectChat: (sessionKey) => {
      selectionAnchorRef.current = sessionKey;
      setChatSelected(sessionKey, true);
    },
    cancelSelection: clearSelection,
    clickSelection, beginSelectionDrag, continueSelectionDrag,
    beginSelectionLongPress, moveSelectionLongPress, takeLongPressContextMenu, takeLongPressClick,
    projectOrganisation,
  };
  // Every row sits in the same fragment whether or not it is the active one,
  // with the team rows null around the others. Swapping a bare row for a
  // fragment when a chat became active re-created its element, and a drag
  // that had just begun on that row lost its source mid-drag: Chrome then
  // stayed in drag mode, no pointer events, no hover, until a reload
  // (operator, 2026-09-16: "if I slip it a little and try and drag").
  const renderChatRow = (s: TaggedSessionRow, padLeft = 0): ReactNode => (
    <Fragment key={s.key}>
      {chatRow(s, chatRowContext, padLeft)}
      {teamRowsFor(s.key, padLeft)}
    </Fragment>
  );

  const currentPictureChat = pictureChat ? (availableSessionsByKey.get(pictureChat.key) ?? pictureChat) : null;

  return (
    <div ref={listRef} data-sidebar-chat-list data-sidekick-list={sidekick ? "" : undefined} className="relative flex-1 min-h-0 flex flex-col">
      {/* The top of the list (the search box with the filter in it, and the quick filters) stays fixed above the
          scroller so it remains in view as the list scrolls and never covers a row. The Sidekick panel has neither
          and keeps the filter in its first heading. While the box holds text its results take the place of
          everything below, the list of agents aside. The scroller carries the sidebar's own solid colour so Chrome
          on Windows keeps ClearType, and `isolate` keeps its positioned layers beneath the
          fixed search box's caret layer. */}
      <SidebarChatSearch
        enabled={!sidekick}
        filterMenu={filterMenu}
        quickFilters={{
          filter: chatFilter,
          onFilter: setChatFilter,
          unread: unreadChatCount,
          agentName: filterAgentName,
          onDropAgent: () => pickAgent(null, "chip"),
          disabled: !agentsReady || selectionMode,
        }}
        disabled={!agentsReady || selectionMode}
        pickingAgent={pickingAgent}
        onOpenChange={handleSearchOpenChange}
        onScrollRestored={listScroll.noteScroll}
        scope={{ agentId: projectSelectedAgentId ?? null, projectId: sidebarAllProjects ? undefined : lastProjectId }}
        scopeReady={projectScopeReady && agentScope.ready}
        activeKey={activeKey}
        knownChat={(sessionKey) => {
          const session = availableSessionsByKey.get(sessionKey);
          return session
            ? {
                title: displayTitle(sessionTitle(session)),
                ...chatRowContent(session),
                unread: session.unread,
                unreadCount: session.unreadAgentCount,
                pinned: effectivePinnedKeys.has(session.key) && projectOrganisation,
              }
            : undefined;
        }}
        showPins={projectOrganisation}
        participated={sidebarFilterRequest(chatFilter).participated === true}
        agentNameOf={agentNameOf}
        needsYouKeys={needsYouKeys}
        // The open chat's result is already on screen: a press only closes the phone's drawer, and never folds
        // the hidden list's helpers as a press on the open lead's own row does.
        onNavigate={onNavigate}
        onOpen={(sessionKey, target) => {
          if (sessionKey.toLowerCase() === activeKey) onNavigate?.();
          else openSession(sessionKey, target);
        }}
        scrollRef={scrollRef}
        aboveTop={topContent ? (
          <>
            {topContent}
            <div data-sidebar-nav-divider aria-hidden="true" className="mx-3 mt-3.5 mb-2 h-px bg-sidebar-border" />
          </>
        ) : undefined}
        topRowEnd={topRowEnd}
        wrapBody={(body) => (
          <div className="relative flex-1 min-h-0 flex flex-col isolate">
            <div
              ref={scrollRef}
              data-selection-mode={selectionMode ? "" : undefined}
              className="flex-1 min-h-0 overflow-y-auto overscroll-contain scrollbar-none bg-sidebar scroll-pt-10 data-[selection-mode]:scroll-pt-20"
              style={hasTopContent ? {
                scrollPaddingTop: selectionMode
                  ? "calc(var(--sidebar-list-top-h, 0px) + 5rem)"
                  : "calc(var(--sidebar-list-top-h, 0px) + 2.5rem)",
              } : undefined}
              onScroll={(e) => {
                updateHeaderPushFade();
                const el = e.currentTarget;
                listScroll.onScroll(el.scrollTop);
                if (
                  hasMore
                  && !searchOpenRef.current
                  && !loading
                  && !loadingMore
                  && el.scrollHeight - el.scrollTop - el.clientHeight < 280
                ) {
                  loadMore();
                }
              }}
            >
              {sidekick ? topContent : null}
              {body}
            </div>
            <OverlayScrollbar scrollRef={scrollRef} />
          </div>
        )}
      >
      {selectionMode && (
        <SidebarChatSelectionControls
          selectedCount={selectedKeys.size}
          busyAction={selectionBusyAction}
          projectsEnabled={projectsEnabled}
          destinationProjects={projects}
          excludeProjectIds={moveExcludeIds}
          projectOrganisation={projectOrganisation && !!selectedFolderProjectId}
          folders={selectionFolders}
          selectedFolderId={selectedFolderId}
          deleteSelectionOpen={deleteSelectionOpen}
          deleteProgress={deleteProgress}
          onHide={() => { void hideSelection(); }}
          onMoveToFolder={moveSelectionToFolder}
          onCreateFolder={createFolderForSelection}
          onMoveToProject={(projectId) => { void moveSelection(projectId); }}
          onDeleteSelectionOpenChange={setDeleteSelectionOpen}
          onConfirmDelete={(action) => { void runDeleteSelection(action); }}
          onCancelSelection={clearSelection}
          onCancelDeleteProgress={() => {
            deleteCancelRequestedRef.current = true;
            setDeleteProgress((previous) => previous
              ? { ...previous, cancelRequested: true }
              : previous);
          }}
        />
      )}
      <div data-sidebar-chat-body className="px-2">
      {pickingAgent ? (
        <div
          ref={agentPickerRef}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            setPickingAgent(false);
            focusAfterAgentChange(listRef.current, "all-agents");
          }}
        >
          <SidebarAgentPicker agents={rankedAgents} currentAgentId={projectSelectedAgentId ?? null} onPick={pickAgent} />
        </div>
      ) : (
      <>
      {/* Foldered chats stay visible in selection mode. Management controls do
          not, so the list cannot change underneath a range selection. */}
      {projectOrganisation && folders.folders.length > 0 ? (
        <>
          <RowActionsContextMenu
            items={selectionMode || allProjectOrganisation ? [] : [{
              key: "new-folder",
              label: "New folder",
              icon: Folder,
              onSelect: beginNewFolder,
            }]}
          >
            <div
              data-push-header
              className={`sticky ${selectionMode ? "top-[calc(var(--sidebar-list-top-h,0px)+2.75rem)]" : "top-[var(--sidebar-list-top-h,0px)]"} z-10 ${SIDEBAR_GROUP_HEADER} [&>*]:opacity-[var(--push-fade,1)]`}
            >
              <button
                type="button"
                data-sidebar-touch-target
                aria-expanded={!folders.foldersHidden}
                onClick={() => folders.setFoldersHidden(!folders.foldersHidden)}
                className={SIDEBAR_GROUP_HEADING}
              >
                Folders
              </button>
              {unreadInHiddenFolders ? <UnreadDot label="Unread chats in hidden folders" /> : null}
              <div className="flex-1" aria-hidden="true" />
              <button
                type="button"
                data-sidebar-touch-target
                aria-expanded={!folders.foldersHidden}
                onClick={() => folders.setFoldersHidden(!folders.foldersHidden)}
                title={folders.foldersHidden ? "Show folders" : "Hide folders"}
                className={SIDEBAR_GROUP_TOGGLE}
              >
                {folders.foldersHidden ? "Hidden" : "All"}
                {folders.foldersHidden
                  ? <ChevronDown className="w-3 h-3" aria-hidden="true" />
                  : <ChevronUp className="w-3 h-3" aria-hidden="true" />}
              </button>
            </div>
          </RowActionsContextMenu>
          {!folders.foldersHidden ? (
            <FolderTree
              ref={folderTreeRef}
              folders={folders}
              rowsByFolder={rowsByFolder}
              renderChatRow={renderChatRow}
              folderStats={folderStats}
              folderPages={folderPageStatus}
              onFolderVisible={ensureFolder}
              onLoadMore={loadMoreFolder}
              renderUnreadBadge={(count) => <UnreadCountBadge count={count} />}
              draggedChatKeys={draggedChatKeys}
              activeFolderId={activeFolderId}
              onDropChats={(chatKeys, folderId) => {
                if (allProjectOrganisation) {
                  const destination = chatFolderRef(folderId);
                  const chats = scopedChatsForKeys(chatKeys);
                  if (
                    !destination
                    || chats.length !== chatKeys.length
                    || chats.some((chat) => chat.projectId !== destination.projectId)
                  ) return;
                  allProjectFolders.assignScopedChats(chats, folderId);
                } else {
                  folders.assignChats(chatKeys, folderId);
                }
                void unpinChats(chatKeys);
                setDraggedChatKeys([]);
                if (selectionMode) clearSelection();
              }}
              managementDisabled={selectionMode}
              folderOwnerNames={folderOwnerNames}
              projectIdForChat={(sessionKey) => availableSessionsByKey.get(sessionKey)?.projectId}
            />
          ) : null}
        </>
      ) : null}
      {/* Pinned section, below the folders (operator, 2026-09-16). */}
      {projectOrganisation ? <PinnedChatsSection
        rowCtx={chatRowContext}
        pinnedSessions={pinnedSessions}
        pinKeysInOrder={pinKeysInOrder}
        visiblePins={visiblePins}
        draggedUnpinnedChatKeys={draggedUnpinnedChatKeys}
        pinnedDropTarget={pinnedDropTarget}
        setPinnedDropTarget={setPinnedDropTarget}
        pinnedModeLabel={pinnedModeLabel}
        nextPinnedMode={nextPinnedMode}
        folders={folders}
        filterAgentName={filterAgentName}
        pinChats={pinChats}
        pinnedPositionActions={pinnedPositionActions}
        clearSelection={clearSelection}
        selectionBusyAction={selectionBusyAction}
        onNavigate={onNavigate}
        teamRowsFor={teamRowsFor}
        parentKey={teamParentKey}
      /> : null}

      {/* Recent chats grouped by day. While a cold scope's first fetch is in
          flight the list is legitimately empty -- keep the area blank rather
          than flashing "No chats yet" before the rows land. */}
      <SidebarChatDropZone
        draggedChatKeys={recentDropCandidateKeys(draggedChatKeys, {
          visiblePinKeys,
          effectivePinnedKeys,
          isFoldered: (chatKey) => {
            const session = availableSessionsByKey.get(chatKey);
            return !!session && folders.folderOf(session.key, session.projectId) !== null;
          },
        })}
        disabled={!projectOrganisation || selectionBusyAction !== null}
        onDropChats={(chatKeys) => {
          if (allProjectOrganisation) {
            const chats = scopedChatsForKeys(chatKeys);
            if (chats.length !== chatKeys.length) return;
            allProjectFolders.assignScopedChats(chats, null);
          } else {
            folders.assignChats(chatKeys, null);
          }
          void unpinChats(chatKeys);
          setDraggedChatKeys([]);
          if (selectionMode) clearSelection();
        }}
      >
        {/* The stand-in for an open helper's parent is the first row under
            the first header: under Recent when the scope has no chats of
            its own (it takes the empty state's place, so nothing swaps
            between a spacer, the "No chats yet" text and a row as the list
            loads), else at the top of the first day group. */}
        {groups.length === 0 ? (
          <>
            <div data-push-header className={`sticky ${selectionMode ? "top-[calc(var(--sidebar-list-top-h,0px)+2.75rem)]" : "top-[var(--sidebar-list-top-h,0px)]"} z-10 ${SIDEBAR_GROUP_HEADER} [&>*]:opacity-[var(--push-fade,1)]`}>
              <span className={SIDEBAR_GROUP_HEADING}>Recent</span>
              <div className="flex-1" aria-hidden="true" />
              {sidekick ? filterMenu : null}
            </div>
            {parentStandIn ? (
              <div data-testid="sidebar-parent-stand-in">{renderChatRow(parentStandIn)}</div>
            ) : loading ? <div className="flex-1" /> : <div className="px-[9px] py-4 text-sm text-muted-foreground">{sidebarEmptyStateText(chatFilter)}</div>}
          </>
        ) : (
          groups.map((group, gi) => (
            <div key={group.label}>
              <div data-push-header className={`sticky ${selectionMode ? "top-[calc(var(--sidebar-list-top-h,0px)+2.75rem)]" : "top-[var(--sidebar-list-top-h,0px)]"} z-10 ${SIDEBAR_GROUP_HEADER} [&>*]:opacity-[var(--push-fade,1)]`}>
                <button
                  type="button"
                  data-sidebar-touch-target
                  onClick={() => {
                    navigate("/search?scope=sessions");
                    onNavigate?.();
                  }}
                  className={SIDEBAR_GROUP_HEADING}
                >
                  {group.label}
                </button>
                <div className="flex-1" aria-hidden="true" />
                {sidekick && gi === 0 ? filterMenu : null}
              </div>
              <div>
                {/* A direct child of the spaced column, like every row, so
                    the gap to its helper rows is the list's own 2px. */}
                {group.standIn && parentStandIn ? renderChatRow(parentStandIn) : null}
                {group.sessions.map((s) => renderChatRow(s))}
              </div>
            </div>
          ))
        )}
      </SidebarChatDropZone>
      {loadingMore ? (
        <div className="flex h-7 items-center justify-center text-muted-foreground" aria-live="polite">
          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
          <span className="sr-only">Loading more chats</span>
        </div>
      ) : null}
      {starterChats.ready &&
      starterChats.items.length > 0 &&
      showsStarterChatsForScope({
        sidekick: Boolean(sidekick),
        selectionMode,
        pickingAgent,
        filter: chatFilter,
        agentId: projectSelectedAgentId,
      }) ? (
        <StarterChatsSection
          items={starterChats.items}
          projectId={projectsEnabled && !sidebarAllProjects ? lastProjectId : undefined}
          projectScopeReady={projectScopeReady}
          onDismiss={starterChats.dismiss}
          onNavigate={onNavigate}
        />
      ) : null}
      {/* Search all chats link. Not on the panel, which cannot leave its
          page: the route guard would only put it back. */}
      {!sidekick && <button
        onClick={() => {
          navigate("/search?scope=sessions");
          onNavigate?.();
        }}
        className={`flex min-h-[30px] ${COARSE_ROW} items-center gap-2 px-[9px] py-1.5 rounded-[9px] text-[12px] text-muted-foreground hover:text-foreground hover:bg-sidebar-accent transition-colors w-full`}
      >
        <Search className="w-3.5 h-3.5 shrink-0" />
        <span>Search all chats</span>
      </button>}
      </>
      )}
      </div>
      </SidebarChatSearch>

      {currentPictureChat && pictureChat ? (
        <Suspense fallback={null}>
          <ChatPictureDialog
            key={pictureChat.key}
            // The row as it is now: its picture may have been changed by its agent meanwhile.
            chat={currentPictureChat}
            title={displayTitle(sessionTitle(currentPictureChat))}
            agentName={agentNameOf(currentPictureChat.agentId)}
            // A save that ends after its dialog was closed must not close another chat's.
            onClose={() => setPictureChat((current) => (current === pictureChat ? null : current))}
            onSaved={rereadRow}
          />
        </Suspense>
      ) : null}

      <AlertDialog open={!!deleteTarget} onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete chat?</AlertDialogTitle>
            <AlertDialogDescription>
              Move "{deleteTarget?.title}" and every linked child chat to Trash so they can be restored later, or delete the complete chat tree permanently.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={confirmPermanentDelete}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Delete permanently
            </AlertDialogAction>
            <AlertDialogAction
              onClick={confirmDelete}
            >
              Move to Trash
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={markAllReadCount !== null}
        onOpenChange={(open) => { if (!open && !markAllReadBusy) setMarkAllReadCount(null); }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {markAllReadCount === 1 ? "Mark 1 chat read?" : `Mark ${markAllReadCount ?? 0} chats read?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {`This clears the unread mark on every unread chat under ${markAllReadFilterLabel} ${sidebarAllProjects ? "across all projects" : "in this project"}${projectSelectedAgentId ? ` with ${scopeLabel}` : ""}. Chats outside that selection keep their mark, and the chats themselves are not changed.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={markAllReadBusy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={markAllReadBusy}
              onClick={(event) => { event.preventDefault(); confirmMarkAllRead(); }}
            >
              Mark read
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

    </div>
  );
}
