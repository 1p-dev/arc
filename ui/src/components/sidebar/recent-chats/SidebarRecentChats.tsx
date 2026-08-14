// Sidebar recent chats -- native scroll with sticky day headers + pin toggle
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { OverlayScrollbar } from "@/components/OverlayScrollbar";
import { Archive, ArrowDown, ArrowUp, ChevronDown, ChevronRight, ChevronUp, Folder, FolderInput, Loader2, MessageSquare, MoreHorizontal, Pin, Search, Trash2, Users, X } from "lucide-react";
import { useActiveSessionKeys } from "@/hooks/useActiveSessionKeys";
import { useSession } from "@/contexts/SessionContext";
import { useSiteSettings } from "@/contexts/SiteSettingsContext";
import { useAgentUsage, rankAgentsByUsage } from "@/hooks/useAgentUsage";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { agentPagePathForSelection, newChatPathForSelection, resolveSidebarAgentScope, sidebarAgentIdForPath } from "@/lib/sidebar-agent-scope";
import { canChatWithAgent, filterSessionBrowsableAgents, isEngramSession } from "@/lib/agent-detail-policy";
import type { TaggedSessionRow } from "@/monitors/hooks";
import type { AgentEntry } from "@/monitors/agents";
import { GatewayContext } from "@/gateway/store";
import { beginEarlyChatOpen } from "@/gateway/chatOpenCoordinator";
import { sessionTitle } from "@/components/session-helpers";
import { RowActionsContextMenu, RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { ProjectPickerPanel } from "@/components/ProjectPicker";
import { FolderPickerPanel } from "@/components/sidebar/recent-chats/FolderPicker";
import { FolderTree, type FolderTreeHandle } from "@/components/sidebar/recent-chats/FolderTree";
import { SidebarChatDropZone } from "@/components/sidebar/recent-chats/SidebarChatDropZone";
import { aggregateFolderStats, moveKeysAroundTarget, nextPinnedDisplayMode, orderedFolderRows, useChatFolders, visibleFolderIds } from "@/hooks/useChatFolders";
import { useInlineRename } from "@/hooks/useInlineRename";
import { SidebarChatSelectionControls, type SidebarDeleteProgress, type SidebarSelectionBusyAction } from "@/components/sidebar/recent-chats/SidebarChatSelectionControls";
import { useProject } from "@/contexts/ProjectContext";
import { moveChatToTrash, permanentlyDeleteChat, type ChatTrashCandidate } from "@/lib/chat-trash";

import { errorMessage, showPersistentTrashError } from "@/lib/trash-notifications";
import { afterNextPaint, beginSidebarChatNavigation, finishSidebarNavigation, preserveSidebarComposerFocusFrame, pushSidebarChatHistoryEntry } from "@/lib/sidebar-navigation";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { isNewChatPath, sessionKeyFromChatPath } from "../nav-items";
import { SidebarChatSelectButton, UnreadCountBadge } from "./row-parts";
import { type SessionMenuAction, displayTitle, groupByDay, sessionRowActions } from "./session-rows";
import { useSidebarFolderPages } from "./useSidebarFolderPages";
import { useSidebarSessions } from "./useSidebarSessions";
import { useChatPinning } from "./useChatPinning";
import { useChatBulkActions } from "./useChatBulkActions";
import { useChatSelectionGestures } from "./useChatSelectionGestures";
const PINS_DEFAULT = 6;

export interface SidebarRecentChatsProps {
  agents: AgentEntry[];
  agentsReady: boolean;
  onNavigate?: () => void;
  menuPulse?: number;
  onPickerActivity?: () => void;
  topContent?: ReactNode;
}

export function SidebarRecentChats({ agents, agentsReady, onNavigate, menuPulse, onPickerActivity, topContent }: SidebarRecentChatsProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const { activeSession, continueSession, forkSession, resetChat, selectedAgentId, setSelectedAgentId } = useSession();
  const gw = useContext(GatewayContext);
  const { settings: chatFolderSettings } = useSiteSettings();
  const {
    enabled: projectsEnabled,
    projects,
    selectedProjectId,
  } = useProject();
  // Sidebar chat folders are server-backed and isolated to the selected
  // project. There is deliberately no all-projects folder scope.
  const folders = useChatFolders(chatFolderSettings.userName, selectedProjectId);
  const folderTreeRef = useRef<FolderTreeHandle>(null);
  const beginNewFolder = () => {
    if (!folders.foldersHidden) {
      folderTreeRef.current?.beginNew();
      return;
    }
    folders.setFoldersHidden(false);
    requestAnimationFrame(() => folderTreeRef.current?.beginNew());
  };
  const [unreadOnly, setUnreadOnly] = useState(false);
  const sidebarAgents = useMemo(() => filterSessionBrowsableAgents(agents), [agents]);

  // Highlight the open chat's row from the URL so selection moves in the same
  // render as navigation. activeSession is only a fallback for legacy paths;
  // new-chat routes deliberately clear the highlight. Keys are lowercased
  // because deep-linked URLs can differ in case from the index.
  const onChatSurface = location.pathname === "/" || location.pathname === "/chat" || location.pathname.startsWith("/chat/");
  const activeKey = onChatSurface && !isNewChatPath(location.pathname)
    ? (sessionKeyFromChatPath(location.pathname) ?? activeSession?.key)?.toLowerCase()
    : undefined;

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
  const routeAgentId = sidebarAgentIdForPath(location.pathname, null);
  const requestedAgentId = routeAgentId ?? selectedAgentId;
  const agentScope = resolveSidebarAgentScope(sidebarAgents, requestedAgentId, agentsReady);
  const projectSelectedAgentId = agentScope.agentId;
  const folderPrefetchIds = useMemo(
    () => folders.foldersHidden
      ? []
      : orderedFolderRows(folders.folders)
        .slice(0, 10)
        .map(({ folder }) => folder.id),
    [folders.folders, folders.foldersHidden],
  );
  const folderIdsKey = useMemo(
    () => folders.folders.map((folder) => folder.id).join("\u0000"),
    [folders.folders],
  );
  const folderMembershipRef = useRef({
    assign: folders.assign,
    folderIdsKey,
    revision: 0,
  });
  if (
    folderMembershipRef.current.assign !== folders.assign
    || folderMembershipRef.current.folderIdsKey !== folderIdsKey
  ) {
    folderMembershipRef.current = {
      assign: folders.assign,
      folderIdsKey,
      revision: folderMembershipRef.current.revision + 1,
    };
  }
  const folderMembershipRevision = folderMembershipRef.current.revision;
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
    removeLocal: removeRecentLocal,
    refetch,
  } = useSidebarSessions(
    agentsReady ? sidebarAgents : [],
    projectSelectedAgentId,
    selectedProjectId,
    unreadOnly,
    agentScope.ready,
    folderMembershipRevision,
    folderPrefetchIds,
    folders.pinnedMode === "expanded",
  );
  const {
    folderSessions,
    folderPageStatus,
    ensureFolder,
    loadMoreFolder,
    markReadLocal: markFolderReadLocal,
    removeLocal: removeFolderLocal,
  } = useSidebarFolderPages({
    agents: agentsReady ? sidebarAgents : [],
    filterAgentId: projectSelectedAgentId,
    projectId: selectedProjectId,
    unreadOnly,
    scopeReady: agentScope.ready,
    membershipRevision: folderMembershipRevision,
    prefetchedPages: prefetchedFolderPages,
    prefetching: loading,
    prefetchFolderIds: folderPrefetchIds,
  });
  const sessions = useMemo(() => {
    const known = new Set(recentSessions.map((session) => session.key));
    return [
      ...recentSessions,
      ...folderSessions.filter((session) => !known.has(session.key)),
    ];
  }, [folderSessions, recentSessions]);
  const folderStats = useMemo(
    () => aggregateFolderStats(folders.folders, directFolderStats),
    [directFolderStats, folders.folders],
  );
  // When the chat surface has scoped us to one agent, label the recent group
  // with that agent's name so it's clear why the list is filtered. Off the
  // chat surface (selectedAgentId null) we drop the suffix entirely.
  const filterAgent = useMemo(
    () => sidebarAgents.find((agent) => agent.id === projectSelectedAgentId),
    [sidebarAgents, projectSelectedAgentId],
  );
  const filterAgentName = projectSelectedAgentId
    ? filterAgent?.name || filterAgent?.identity?.name || projectSelectedAgentId
    : null;

  // A project switch can leave the previous project's agent in the shared
  // session scope. Render from the validated selection immediately, then
  // clean the stale value after the authoritative membership lookup settles.
  // Agent-detail and new-chat routes are separate immediate intent and must
  // not clear the persisted selection while their agent is being resolved.
  useEffect(() => {
    if (routeAgentId || !agentsReady || !selectedAgentId || projectSelectedAgentId) return;
    setSelectedAgentId(sidebarAgents.some((agent) => agent.id === "main") ? "main" : null);
  }, [agentsReady, sidebarAgents, projectSelectedAgentId, routeAgentId, selectedAgentId, setSelectedAgentId]);

  const [pickingAgent, setPickingAgent] = useState(false);
  // Clicking anything in the nav above collapses the picker back to the chat
  // list: navigations via the route, non-navigating interactions (menu
  // section toggles, New-chat-on-blank-chat) via the menuPulse counter.
  useEffect(() => {
    setPickingAgent(false);
  }, [location.pathname, menuPulse]);
  const scopeLabel = !agentsReady ? "Loading agents..." : projectSelectedAgentId ? filterAgentName : "All agents";
  const { usage } = useAgentUsage();
  const rankedAgents = useMemo(
    () => agentsReady ? rankAgentsByUsage(sidebarAgents, usage, ["main", "general", "passthrough"]) : [],
    [agentsReady, sidebarAgents, usage],
  );
  const pickAgent = useCallback((id: string | null) => {
    // A pick is a nav interaction too: collapse any open menu section above.
    onPickerActivity?.();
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
  }, [onPickerActivity, setSelectedAgentId, navigate, location.pathname]);

  // No crossfade on scope change any more: useSidebarSessions seeds the new
  // scope's rows (cached, else empty) DURING the switch render, so the old
  // scope's rows can never paint under the new heading -- the case the old
  // fade-out-wait-fade-in existed to hide. A cached scope swaps instantly; a
  // cold one shows an empty list until its first fetch lands.

  // Track in-flight pin/unpin/hide/delete for spinner feedback. Shared across
  // all of them, so it stays here rather than inside the pinning hook.
  const [busyKeys, setBusyKeys] = useState<Set<string>>(new Set());

  const availableSessionsRef = useRef(new Map<string, TaggedSessionRow>());
  const {
    pinnedKeys,
    effectivePinnedKeys,
    pinnedSessions,
    pinChats,
    unpinChats,
  } = useChatPinning({
    serverPinnedSessions: pinned,
    sessions,
    pinnedOrder: folders.pinnedOrder,
    availableSessionsRef,
    refetch,
    setBusyKeys,
  });

  // Exclude pinned sessions from the recent groups to avoid duplicates
  const unpinnedSessions = useMemo(() => sessions.filter((s) => !effectivePinnedKeys.has(s.key)), [sessions, effectivePinnedKeys]);
  // A chat assigned to a folder is drawn under that folder instead of in the day
  // groups. folderOf returns null for a dangling assignment, so a chat whose
  // folder is gone falls back into Recent rather than disappearing.
  const rowsByFolder = useMemo(() => {
    const map = new Map<string, TaggedSessionRow[]>();
    for (const s of unpinnedSessions) {
      const fid = folders.folderOf(s.key);
      if (!fid) continue;
      const rows = map.get(fid);
      if (rows) rows.push(s);
      else map.set(fid, [s]);
    }
    return map;
  }, [unpinnedSessions, folders]);
  const unfiledSessions = useMemo(
    () => unpinnedSessions.filter((s) => !folders.folderOf(s.key)),
    [unpinnedSessions, folders],
  );
  const groups = useMemo(() => groupByDay(unfiledSessions), [unfiledSessions]);
  const activeFolderId = useMemo(() => {
    if (!activeKey) return null;
    const assignedSessionKey = Object.keys(folders.assign).find(
      (sessionKey) => sessionKey.toLowerCase() === activeKey,
    );
    return assignedSessionKey ? folders.folderOf(assignedSessionKey) : null;
  }, [activeKey, folders]);

  const visiblePins = useMemo(
    () => folders.pinnedMode === "minimized"
      ? []
      : folders.pinnedMode === "expanded"
        ? pinnedSessions
        : pinnedSessions.slice(0, PINS_DEFAULT),
    [folders.pinnedMode, pinnedSessions],
  );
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
    () => folders.foldersHidden
      ? []
      : visibleFolderIds(folders.folders)
        .flatMap((folderId) => rowsByFolder.get(folderId) ?? []),
    [folders.folders, folders.foldersHidden, rowsByFolder],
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
  } = useChatSelectionGestures({
    displayedSessions,
    displayedSessionsByKey,
    activeKeyLookup,
    availableSessionKeys,
    selectedProjectId,
    projectSelectedAgentId,
    unreadOnly,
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
    const finishOpen = () => {
      if (scheduledOpenKeyRef.current === key) {
        cancelScheduledOpenRef.current = null;
        scheduledOpenKeyRef.current = null;
      }
      markReadLocal(key);
      markFolderReadLocal(key);
      void continueSession(key);
      pushSidebarChatHistoryEntry(navigate, key);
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
      ...pinnedSessions.map((session) => session.key),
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
  const selectedFolderId = useMemo<string | null | undefined>(() => {
    const keys = [...selectedKeys];
    if (keys.length === 0) return undefined;
    const firstFolderId = folders.folderOf(keys[0]);
    return keys.every((key) => folders.folderOf(key) === firstFolderId)
      ? firstFolderId
      : undefined;
  }, [folders, selectedKeys]);
  const {
    moveSelectionToFolder,
    createFolderForSelection,
    beginSelectionMode,
    hideSelection,
    moveSelection,
    moveChatToProject,
    runDeleteSelection,
  } = useChatBulkActions({
    folders,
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

  const destinationProjects = useMemo(
    () => projects.filter((project) => project.id !== selectedProjectId),
    [projects, selectedProjectId],
  );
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
      {
        key: "move-folder-selection",
        label: "Move to folder…",
        icon: Folder,
        disabled: noSelection || busy,
        submenuClassName: "z-[70] w-72 max-w-[calc(100vw-1rem)] p-0",
        submenuArrow: true,
        submenu: (closeMenu) => (
          <FolderPickerPanel
            folders={folders.folders}
            value={selectedFolderId}
            onChange={moveSelectionToFolder}
            onCreate={createFolderForSelection}
            onRequestClose={closeMenu}
          />
        ),
      },
      {
        key: "move-selection",
        label: "Move to project…",
        icon: FolderInput,
        disabled: noSelection || busy || !projectsEnabled || destinationProjects.length === 0,
        hint: projectsEnabled && destinationProjects.length === 0 ? "No destination" : undefined,
        submenuClassName: "z-[70] w-72 max-w-[calc(100vw-1rem)] p-0",
        submenuArrow: true,
        submenu: (closeMenu) => (
          <ProjectPickerPanel
            projects={destinationProjects}
            onChange={(projectId) => { void moveSelection(projectId); }}
            onRequestClose={closeMenu}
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
    destinationProjects,
    folders.folders,
    hideSelection,
    moveSelection,
    moveSelectionToFolder,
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
    void gw.request("sessions.title.set", { sessionKey: key, title }).then(() => refetch());
  });

  const onMenuAction = (action: SessionMenuAction, key: string, isPinned: boolean, title: string) => {
    switch (action) {
      case "select": void beginSelectionMode(key); break;
      case "pin": handlePin(key); break;
      case "unpin": handleUnpin(key); break;
      case "rename": rename.begin(key, title); break;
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
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const updateHeaderPushFade = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const stickyTop = el.getBoundingClientRect().top + (selectionMode ? 44 : 0);
    el.querySelectorAll<HTMLElement>("[data-push-header]").forEach((h) => {
      const r = h.getBoundingClientRect();
      const push = stickyTop - r.top; // >0 once the header is being pushed out
      const fade = push <= 0 ? 1 : Math.max(0, 1 - push / Math.max(1, r.height * 0.6));
      h.style.setProperty("--push-fade", String(fade));
      // A pushed header's (invisible) button shouldn't swallow clicks.
      h.style.pointerEvents = fade < 1 ? "none" : "";
    });
  }, [selectionMode]);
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

  if (initialLoading) {
    // Keep the nav (topContent) visible while the first chat fetch is in
    // flight -- only the list area below it stays blank.
    return (
      <div className="flex-1 min-h-0 flex flex-col">
        <div className="flex-1 min-h-0 overflow-y-auto scrollbar-none">{topContent}</div>
      </div>
    );
  }

  const agentSwitcher = (
    <button
      type="button"
      data-sidebar-navigation-row
      disabled={!agentsReady || selectionMode}
      onClick={() => {
        // Opening the picker collapses any open nav menu section (the pulse
        // handles the reverse: a nav toggle collapses this picker).
        if (!pickingAgent) onPickerActivity?.();
        setPickingAgent(!pickingAgent);
      }}
      className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-l-full text-sm font-normal transition-colors disabled:cursor-wait disabled:opacity-60 ${pickingAgent ? "bg-sidebar-accent" : "hover:bg-sidebar-accent"}`}
      title={selectionMode ? "Cancel selection before switching agents" : `Agent: ${scopeLabel} — tap to switch`}
      aria-label={`Switch agent (current: ${scopeLabel})`}
    >
      {filterAgent ? (
        <img src={getAgentAvatarUrl(filterAgent)} onError={handleAvatarError(filterAgent)} alt="" className="w-5 h-5 rounded-full object-cover shrink-0" draggable={false} />
      ) : (
        <Users className="w-5 h-5 shrink-0 text-brand-icon" strokeWidth={2} />
      )}
      <span className="flex-1 text-left truncate text-sidebar-foreground">{scopeLabel}</span>
      <ChevronRight className={`w-4 h-4 shrink-0 text-muted-foreground transition-transform ${pickingAgent ? "rotate-90" : ""}`} />
    </button>
  );

  const unreadToggle = (
    <button
      type="button"
      data-sidebar-touch-target
      aria-pressed={unreadOnly}
      onClick={() => setUnreadOnly((value) => !value)}
      className={`flex items-center gap-0.5 text-[11px] font-normal whitespace-nowrap transition-colors ${unreadOnly ? "text-foreground" : "text-muted-foreground/50 hover:text-foreground"}`}
      title={unreadOnly ? "Show all non-pinned chats" : "Show unread non-pinned chats only"}
    >
      {unreadOnly ? "Unread only" : "All"}
      <ChevronDown className="w-3 h-3" aria-hidden="true" />
    </button>
  );

  const folderActionFor = (session: TaggedSessionRow): RowAction => {
    const currentFolderId = folders.folderOf(session.key);
    return {
      key: "folder-picker",
      label: "Move to folder…",
      icon: Folder,
      separatorBefore: true,
      submenuClassName: "z-[70] w-72 max-w-[calc(100vw-1rem)] p-0",
      submenuArrow: true,
      submenu: (closeMenu) => (
        <FolderPickerPanel
          folders={folders.folders}
          value={currentFolderId}
          onChange={(folderId) => folders.assignChat(session.key, folderId)}
          onCreate={(name) => folders.createFolder(name, session.key)}
          onRequestClose={closeMenu}
        />
      ),
    };
  };
  const projectActionFor = (
    session: TaggedSessionRow,
    isRunning: boolean,
  ): RowAction => ({
    key: "project-picker",
    label: "Move to project…",
    icon: FolderInput,
    disabled: isRunning || !projectsEnabled || destinationProjects.length === 0,
    hint: isRunning
      ? "Running"
      : projectsEnabled && destinationProjects.length === 0
        ? "No destination"
        : undefined,
    submenuClassName: "z-[70] w-72 max-w-[calc(100vw-1rem)] p-0",
    submenuArrow: true,
    submenu: (closeMenu) => (
      <ProjectPickerPanel
        projects={destinationProjects}
        onChange={(projectId) => {
          void moveChatToProject(session.key, projectId);
        }}
        onRequestClose={closeMenu}
      />
    ),
  });
  const movePinnedChat = (
    sessionKey: string,
    targetKey: string,
    position: "before" | "after",
  ) => {
    folders.setPinnedOrder(moveKeysAroundTarget(
      folders.pinnedOrder,
      pinnedSessions.map((session) => session.key),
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
    !busyKeys.has(sessionKey)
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
      "application/x-easy-sidebar-chat",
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
  const renderChatRow = (s: TaggedSessionRow, padLeft = 0): ReactNode => {
    const raw = sessionTitle(s);
    const title = displayTitle(raw);
    const isPinned = effectivePinnedKeys.has(s.key);
    const isActive = s.key.toLowerCase() === activeKey;
    const isUnread = s.unread && !isActive;
    const unreadCount = s.unreadAgentCount;
    const protectedSession = isEngramSession(s.key, s.agentId);
    const isRunning = activeKeyLookup.has(s.key.toLowerCase());
    const isSelected = selectedKeys.has(s.key);
    const selectionDisabled = protectedSession || isRunning;
    if (rename.editingKey === s.key) {
      return (
        <div key={s.key} className="px-3 py-1.5" style={padLeft ? { paddingLeft: padLeft } : undefined}>
          <input
            ref={rename.inputRef}
            value={rename.value}
            onChange={(e) => rename.setValue(e.target.value)}
            onKeyDown={rename.onKeyDown}
            onBlur={rename.onBlur}
            autoFocus
            className="w-full text-[13px] bg-sidebar-accent rounded px-2 py-1 outline-none ring-1 ring-primary"
          />
        </div>
      );
    }
    const actions = protectedSession
      ? []
      : sessionRowActions(
          isPinned,
          (a) => onMenuAction(a, s.key, isPinned, title),
          [folderActionFor(s), projectActionFor(s, isRunning)],
        );
    const contextActions = selectionMode
      ? (isSelected ? selectionActions : [])
      : actions;
    return (
      <RowActionsContextMenu
        key={s.key}
        items={busyKeys.has(s.key) ? [] : contextActions}
        arrow={selectionMode && isSelected}
        contentClassName="w-52"
        onOpenChange={(open) => { if (!open) menuClosedAtRef.current = Date.now(); }}
      >
      <div
        data-sidebar-navigation-row
        data-sidebar-navigation-current={!selectionMode && isActive ? "true" : undefined}
        data-sidebar-chat-unread={isUnread ? "true" : "false"}
        draggable={canDragChat(s.key, isSelected)}
        onDragStart={(event) => beginChatDrag(event, s.key, title, isSelected)}
        onDragEnd={() => setDraggedChatKeys([])}
        className={`group relative flex items-stretch rounded-l-full ${
          selectionMode
            ? selectionDisabled
              ? "opacity-45"
              : isSelected
                ? "bg-primary/10 ring-1 ring-inset ring-primary/30"
                : "hover:bg-sidebar-accent"
            : isActive
              ? "bg-sidebar-primary"
              : "hover:bg-sidebar-accent has-[[data-state=open]]:bg-sidebar-accent data-[state=open]:bg-sidebar-accent"
        } ${draggedChatKeys.includes(s.key) ? "select-none opacity-70" : ""}`}
        style={padLeft ? { paddingLeft: padLeft } : undefined}
      >
        <SidebarChatSelectButton
          title={title}
          selectionMode={selectionMode}
          selected={isSelected}
          disabled={selectionDisabled}
          active={isActive}
          icon={(
            <MessageSquare
              data-sidebar-chat-leading-icon
              className={`h-4 w-4 ${
                isActive || isUnread ? "fill-current" : "fill-transparent"
              }`}
              strokeWidth={2}
              aria-hidden="true"
            />
          )}
          onBeginSelection={() => { void beginSelectionMode(s.key); }}
          onSelectionClick={(event) => clickSelection(event, s.key)}
          onSelectionPointerDown={(event) => beginSelectionDrag(event, s.key, isSelected)}
          onSelectionPointerEnter={(event) => continueSelectionDrag(event, s.key)}
        />
        <button
          type="button"
          disabled={selectionMode && selectionDisabled}
          onClick={(event) => selectionMode
            ? clickSelection(event, s.key)
            : openSession(s.key, event.currentTarget)}
          onPointerDown={(event) => {
            if (selectionMode) beginSelectionDrag(event, s.key, isSelected);
            else preserveSidebarComposerFocusFrame(event.currentTarget.ownerDocument);
          }}
          onPointerEnter={(event) => {
            if (selectionMode) continueSelectionDrag(event, s.key);
          }}
          className={`min-w-0 flex-1 py-1.5 pl-2.5 pr-2.5 text-left text-sm font-normal flex items-center ${
            selectionMode
              ? `select-none ${selectionDisabled ? "cursor-not-allowed text-muted-foreground" : "cursor-default text-sidebar-foreground"}`
              : isActive
                ? "text-sidebar-primary-foreground"
                : "text-sidebar-foreground"
          }`}
          title={selectionMode && isRunning ? `${title} — running` : title}
          aria-current={!selectionMode && isActive ? "page" : undefined}
          aria-pressed={selectionMode ? isSelected : undefined}
        >
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 min-w-0">
              {isPinned && <Pin className={`w-3 h-3 shrink-0 ${isActive ? "text-sidebar-primary-foreground/70" : "text-muted-foreground"}`} />}
              <span className="min-w-0 flex-1 truncate">{title}</span>
              <UnreadCountBadge count={isUnread ? unreadCount : 0} />
            </div>
          </div>
        </button>
        {busyKeys.has(s.key) ? (
          <span className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-muted-foreground">
            <Loader2 className="w-3 h-3 animate-spin" />
          </span>
        ) : !selectionMode ? (
          <RowActionsDropdown
            items={actions}
            modal={false}
            side="right"
            align="end"
            arrow
            contentClassName="w-52"
            trigger={
              <button
                data-sidebar-chat-action
                data-sidebar-touch-target
                type="button"
                aria-label={`${title} chat actions`}
                onClick={(e) => e.stopPropagation()}
                className={`absolute right-0 top-0 bottom-0 flex items-center pl-5 pr-1.5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 transition-opacity focus:outline-none bg-gradient-to-r from-transparent to-40% ${isActive ? "to-sidebar-primary text-sidebar-primary-foreground/80 hover:text-sidebar-primary-foreground data-[state=open]:text-sidebar-primary-foreground [&>span]:hover:bg-white/20 [&[data-state=open]>span]:bg-white/20" : "to-sidebar-accent text-muted-foreground hover:text-foreground data-[state=open]:text-foreground [&>span]:hover:bg-white [&[data-state=open]>span]:bg-white"}`}
              >
                <span className="rounded-full p-0.5"><MoreHorizontal className="w-3.5 h-3.5" /></span>
              </button>
            }
          />
        ) : null}
      </div>
      </RowActionsContextMenu>
    );
  };

  return (
    <div data-sidebar-chat-list className="relative flex-1 min-h-0 flex flex-col">
      {/* ONE scroller for the whole sidebar body: the nav (passed in as
          topContent), the agent-scope row, and the chat list scroll
          together, so every row shares the same right edge. The native
          scrollbar is hidden (scrollbar-none) so it reserves no horizontal
          space; the floating OverlayScrollbar fades in while scrolling
          (and is draggable) in its place. */}
      <div
        ref={scrollRef}
        className="flex-1 min-h-0 overflow-y-auto overscroll-contain scrollbar-none"
        onScroll={(e) => {
          updateHeaderPushFade();
          const el = e.currentTarget;
          if (
            hasMore
            && !loading
            && !loadingMore
            && el.scrollHeight - el.scrollTop - el.clientHeight < 280
          ) {
            loadMore();
          }
        }}
      >
      {topContent}
      <div className="pl-3 mb-1">{agentSwitcher}</div>
      {selectionMode && (
        <SidebarChatSelectionControls
          selectedCount={selectedKeys.size}
          busyAction={selectionBusyAction}
          projectsEnabled={projectsEnabled}
          destinationProjects={destinationProjects}
          folders={folders.folders}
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
      <div className="pl-2">
      {pickingAgent ? (
        // The CURRENT selection is omitted from this list -- the trigger row
        // above already shows it, so listing it again is a dead choice.
        <div className="space-y-0.5">
          {projectSelectedAgentId && (
            <button
              type="button"
              onClick={() => pickAgent(null)}
              className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-l-full hover:bg-sidebar-accent transition-colors min-h-[44px]"
            >
              <span className="w-6 h-6 rounded-full flex items-center justify-center shrink-0">
                <Users className="w-4 h-4 text-brand-icon" strokeWidth={2} />
              </span>
              <span className="flex-1 text-left text-sm truncate text-sidebar-foreground">All agents</span>
            </button>
          )}
          {rankedAgents.filter((a) => a.id !== projectSelectedAgentId).map((a) => {
            const name = a.name || a.identity?.name || a.id;
            return (
              <button
                key={a.id}
                type="button"
                onClick={() => pickAgent(a.id)}
                className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-l-full hover:bg-sidebar-accent transition-colors min-h-[44px]"
                title={name}
              >
                <img src={getAgentAvatarUrl(a)} onError={handleAvatarError(a)} alt="" className="w-6 h-6 rounded-full object-cover shrink-0" draggable={false} />
                <span className="flex-1 text-left text-sm truncate text-sidebar-foreground">{name}</span>
              </button>
            );
          })}
        </div>
      ) : (
      <>
      {/* Pinned section */}
      {(pinnedSessions.length > 0 || draggedUnpinnedChatKeys.length > 0) && (
        <SidebarChatDropZone
          draggedChatKeys={draggedUnpinnedChatKeys}
          disabled={selectionBusyAction !== null}
          contents
          onDropChats={(chatKeys) => {
            folders.setPinnedOrder([
              ...chatKeys,
              ...pinnedSessions.map((session) => session.key),
              ...folders.pinnedOrder,
            ]);
            void pinChats(chatKeys);
            setDraggedChatKeys([]);
            setPinnedDropTarget(null);
            if (selectionMode) clearSelection();
          }}
        >
          <div data-push-header className={`sticky ${selectionMode ? "top-11" : "top-0"} z-10 flex items-center gap-2 px-2 pt-2 pb-0.5 bg-sidebar [&>*]:opacity-[var(--push-fade,1)]`}>
            <button
              type="button"
              data-sidebar-touch-target
              onClick={() => {
                navigate("/search?scope=sessions&pinned=1");
                onNavigate?.();
              }}
              className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap hover:text-foreground transition-colors"
            >
              {filterAgentName ? (
                <>Pinned <span className="ml-0.5 rounded border border-primary/40 px-1 py-px leading-none text-primary">{filterAgentName}</span></>
              ) : "Pinned"}
            </button>
            <div className="h-px flex-1 bg-sidebar-border" />
            <button
              type="button"
              data-sidebar-touch-target
              aria-expanded={folders.pinnedMode !== "minimized"}
              onClick={() => folders.setPinnedMode(nextPinnedMode)}
              title={nextPinnedMode === "expanded"
                ? "Show all pinned chats"
                : nextPinnedMode === "minimized"
                  ? "Hide pinned chats"
                  : "Show pinned chats"}
              className="flex items-center gap-0.5 text-[11px] font-normal text-muted-foreground/50 whitespace-nowrap hover:text-foreground transition-colors"
            >
              {pinnedModeLabel}
              {nextPinnedMode === "minimized"
                ? <ChevronUp className="w-3 h-3" aria-hidden="true" />
                : <ChevronDown className="w-3 h-3" aria-hidden="true" />}
            </button>
          </div>
          {pinnedSessions.length > 0 ? (
            <div className="space-y-0.5">
            {visiblePins.map((s) => {
              const title = displayTitle(sessionTitle(s));
              const isActive = s.key.toLowerCase() === activeKey;
              const isUnread = s.unread && !isActive;
              const unreadCount = s.unreadAgentCount;
              const protectedSession = isEngramSession(s.key, s.agentId);
              const isRunning = activeKeyLookup.has(s.key.toLowerCase());
              const isSelected = selectedKeys.has(s.key);
              const selectionDisabled = protectedSession || isRunning;
              const pinnedOrderPosition = pinnedDropTarget?.key === s.key
                ? pinnedDropTarget.position
                : null;
              if (rename.editingKey === s.key) {
                return (
                  <div key={s.key} className="px-3 py-1.5">
                    <input
                      ref={rename.inputRef}
                      value={rename.value}
                      onChange={(e) => rename.setValue(e.target.value)}
                      onKeyDown={rename.onKeyDown}
                      onBlur={rename.onBlur}
                      autoFocus
                      className="w-full text-[13px] bg-sidebar-accent rounded px-2 py-1 outline-none ring-1 ring-primary"
                    />
                  </div>
                );
              }
              const actions = protectedSession
                ? []
                : sessionRowActions(
                    true,
                    (a) => onMenuAction(a, s.key, true, title),
                    [
                      ...pinnedPositionActions(s.key),
                      folderActionFor(s),
                      projectActionFor(s, isRunning),
                    ],
                  );
              const contextActions = selectionMode
                ? (isSelected ? selectionActions : [])
                : actions;
              return (
                <RowActionsContextMenu
                  key={s.key}
                  items={busyKeys.has(s.key) ? [] : contextActions}
                  arrow={selectionMode && isSelected}
                  contentClassName="w-52"
                  onOpenChange={(open) => { if (!open) menuClosedAtRef.current = Date.now(); }}
                >
                <div
                  data-sidebar-navigation-row
                  data-sidebar-navigation-current={!selectionMode && isActive ? "true" : undefined}
                  data-sidebar-chat-unread={isUnread ? "true" : "false"}
                  draggable={canDragChat(s.key, isSelected)}
                  onDragStart={(event) => beginChatDrag(event, s.key, title, isSelected)}
                  onDragOver={(event) => {
                    if (
                      draggedChatKeys.length === 0
                      || draggedChatKeys.includes(s.key)
                    ) return;
                    event.preventDefault();
                    event.stopPropagation();
                    const rect = event.currentTarget.getBoundingClientRect();
                    const position = event.clientY < rect.top + rect.height / 2
                      ? "before"
                      : "after";
                    event.dataTransfer.dropEffect = "move";
                    setPinnedDropTarget({ key: s.key, position });
                  }}
                  onDragLeave={(event) => {
                    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                    setPinnedDropTarget((current) => current?.key === s.key ? null : current);
                  }}
                  onDrop={(event) => {
                    if (
                      draggedChatKeys.length === 0
                      || draggedChatKeys.includes(s.key)
                    ) return;
                    event.preventDefault();
                    event.stopPropagation();
                    const rect = event.currentTarget.getBoundingClientRect();
                    const position = event.clientY < rect.top + rect.height / 2
                      ? "before"
                      : "after";
                    folders.setPinnedOrder(moveKeysAroundTarget(
                      folders.pinnedOrder,
                      pinnedSessions.map((session) => session.key),
                      draggedChatKeys,
                      s.key,
                      position,
                    ));
                    void pinChats(draggedChatKeys);
                    setDraggedChatKeys([]);
                    setPinnedDropTarget(null);
                    if (selectionMode) clearSelection();
                  }}
                  onDragEnd={() => {
                    setDraggedChatKeys([]);
                    setPinnedDropTarget(null);
                  }}
                  data-pinned-order-target={pinnedOrderPosition ?? undefined}
                  className={`group relative flex items-stretch rounded-l-full ${
                  selectionMode
                    ? selectionDisabled
                      ? "opacity-45"
                      : isSelected
                        ? "bg-primary/10 ring-1 ring-inset ring-primary/30"
                        : "hover:bg-sidebar-accent"
                    : isActive
                      ? "bg-sidebar-primary"
                      : "hover:bg-sidebar-accent has-[[data-state=open]]:bg-sidebar-accent data-[state=open]:bg-sidebar-accent"
                } ${draggedChatKeys.includes(s.key) ? "select-none opacity-70" : ""}`}
                >
                  {pinnedOrderPosition ? (
                    <span
                      aria-hidden="true"
                      className={`pointer-events-none absolute left-2 right-2 z-10 h-0.5 rounded-full bg-primary ${
                        pinnedOrderPosition === "before" ? "top-0" : "bottom-0"
                      }`}
                    />
                  ) : null}
                  <SidebarChatSelectButton
                    title={title}
                    selectionMode={selectionMode}
                    selected={isSelected}
                    disabled={selectionDisabled}
                    active={isActive}
                    icon={(
                      <Pin
                        data-sidebar-chat-leading-icon
                        className={`h-4 w-4 ${
                          isActive || isUnread ? "fill-current" : "fill-transparent"
                        }`}
                        strokeWidth={2}
                        aria-hidden="true"
                      />
                    )}
                    onBeginSelection={() => { void beginSelectionMode(s.key); }}
                    onSelectionClick={(event) => clickSelection(event, s.key)}
                    onSelectionPointerDown={(event) => beginSelectionDrag(event, s.key, isSelected)}
                    onSelectionPointerEnter={(event) => continueSelectionDrag(event, s.key)}
                  />
                  <button
                    type="button"
                    disabled={selectionMode && selectionDisabled}
                    onClick={(event) => selectionMode
                      ? clickSelection(event, s.key)
                      : openSession(s.key, event.currentTarget)}
                    onPointerDown={(event) => {
                      if (selectionMode) beginSelectionDrag(event, s.key, isSelected);
                      else preserveSidebarComposerFocusFrame(event.currentTarget.ownerDocument);
                    }}
                    onPointerEnter={(event) => {
                      if (selectionMode) continueSelectionDrag(event, s.key);
                    }}
                    className={`min-w-0 flex-1 py-1.5 pl-2.5 pr-2.5 text-left text-sm font-normal flex items-center ${
                      selectionMode
                        ? `select-none ${selectionDisabled ? "cursor-not-allowed text-muted-foreground" : "cursor-default text-sidebar-foreground"}`
                        : isActive
                          ? "text-sidebar-primary-foreground"
                          : "text-sidebar-foreground"
                    }`}
                    title={selectionMode && isRunning ? `${title} — running` : title}
                    aria-current={!selectionMode && isActive ? "page" : undefined}
                    aria-pressed={selectionMode ? isSelected : undefined}
                  >
                    <span className="truncate flex-1">{title}</span>
                    <UnreadCountBadge count={isUnread ? unreadCount : 0} />
                  </button>
                  {busyKeys.has(s.key) ? (
                    <span className={`absolute right-2 top-1/2 -translate-y-1/2 p-1 ${isActive ? "text-sidebar-primary-foreground/80" : "text-muted-foreground"}`}>
                      <Loader2 className="w-3 h-3 animate-spin" />
                    </span>
                  ) : !selectionMode ? (
                    <RowActionsDropdown
                      items={actions}
                      modal={false}
                      side="right"
                      align="end"
                      arrow
                      contentClassName="w-52"
                      trigger={
                        <button
                          data-sidebar-chat-action
                          data-sidebar-touch-target
                          type="button"
                          aria-label={`${title} chat actions`}
                          onClick={(e) => e.stopPropagation()}
                          className={`absolute right-0 top-0 bottom-0 flex items-center pl-5 pr-1.5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 transition-opacity focus:outline-none bg-gradient-to-r from-transparent to-40% ${isActive ? "to-sidebar-primary text-sidebar-primary-foreground/80 hover:text-sidebar-primary-foreground data-[state=open]:text-sidebar-primary-foreground [&>span]:hover:bg-white/20 [&[data-state=open]>span]:bg-white/20" : "to-sidebar-accent text-muted-foreground hover:text-foreground data-[state=open]:text-foreground [&>span]:hover:bg-white [&[data-state=open]>span]:bg-white"}`}
                        >
                          <span className="rounded-full p-0.5"><MoreHorizontal className="w-3.5 h-3.5" /></span>
                        </button>
                      }
                    />
                  ) : null}
                </div>
                </RowActionsContextMenu>
              );
            })}
            </div>
          ) : null}
        </SidebarChatDropZone>
      )}
      {/* Foldered chats stay visible in selection mode. Management controls do
          not, so the list cannot change underneath a range selection. */}
      {folders.folders.length > 0 ? (
        <>
          <RowActionsContextMenu
            items={selectionMode ? [] : [{
              key: "new-folder",
              label: "New folder",
              icon: Folder,
              onSelect: beginNewFolder,
            }]}
          >
            <div
              data-push-header
              className={`sticky ${selectionMode ? "top-11" : "top-0"} z-10 flex items-center gap-2 px-2 pt-2 pb-0.5 bg-sidebar [&>*]:opacity-[var(--push-fade,1)]`}
            >
              <button
                type="button"
                data-sidebar-touch-target
                aria-expanded={!folders.foldersHidden}
                onClick={() => folders.setFoldersHidden(!folders.foldersHidden)}
                className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground whitespace-nowrap hover:text-foreground transition-colors"
              >
                Folders
              </button>
              <div className="h-px flex-1 bg-sidebar-border" aria-hidden="true" />
              <button
                type="button"
                data-sidebar-touch-target
                aria-expanded={!folders.foldersHidden}
                onClick={() => folders.setFoldersHidden(!folders.foldersHidden)}
                title={folders.foldersHidden ? "Show folders" : "Hide folders"}
                className="flex items-center gap-0.5 text-[11px] font-normal text-muted-foreground/50 whitespace-nowrap hover:text-foreground transition-colors"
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
                folders.assignChats(chatKeys, folderId);
                void unpinChats(chatKeys);
                setDraggedChatKeys([]);
                if (selectionMode) clearSelection();
              }}
              managementDisabled={selectionMode}
            />
          ) : null}
        </>
      ) : null}
      {/* Recent chats grouped by day. While a cold scope's first fetch is in
          flight the list is legitimately empty -- keep the area blank rather
          than flashing "No chats yet" before the rows land. */}
      <SidebarChatDropZone
        draggedChatKeys={draggedChatKeys.filter(
          (chatKey) => (
            folders.folderOf(chatKey) !== null
            || effectivePinnedKeys.has(chatKey)
          ),
        )}
        disabled={selectionBusyAction !== null}
        onDropChats={(chatKeys) => {
          folders.assignChats(chatKeys, null);
          void unpinChats(chatKeys);
          setDraggedChatKeys([]);
          if (selectionMode) clearSelection();
        }}
      >
        {groups.length === 0 ? (
          <>
            <div data-push-header className={`sticky ${selectionMode ? "top-11" : "top-0"} z-10 flex items-center gap-2 px-2 pt-2 pb-0.5 bg-sidebar [&>*]:opacity-[var(--push-fade,1)]`}>
              <span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">Recent</span>
              <div className="h-px flex-1 bg-sidebar-border" />
              {unreadToggle}
            </div>
            {loading ? <div className="flex-1" /> : <div className="px-3 py-4 text-[13px] text-muted-foreground">{unreadOnly ? "No unread chats" : "No chats yet"}</div>}
          </>
        ) : (
          groups.map((group, gi) => (
            <div key={group.label}>
              <div data-push-header className={`sticky ${selectionMode ? "top-11" : "top-0"} z-10 flex items-center gap-2 px-2 pt-2 pb-0.5 bg-sidebar [&>*]:opacity-[var(--push-fade,1)]`}>
                <button
                  type="button"
                  data-sidebar-touch-target
                  onClick={() => {
                    navigate("/search?scope=sessions");
                    onNavigate?.();
                  }}
                  className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap hover:text-foreground transition-colors"
                >
                  {group.label}
                </button>
                <div className="h-px flex-1 bg-sidebar-border" />
                {gi === 0 && unreadToggle}
              </div>
              <div className="space-y-0.5">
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
      {/* Search all chats link */}
      <button
        onClick={() => {
          navigate("/search?scope=sessions");
          onNavigate?.();
        }}
        className="flex min-h-[44px] items-center gap-2 px-3 py-1.5 rounded-lg text-[12px] text-muted-foreground hover:text-foreground hover:bg-sidebar-accent transition-colors w-full"
      >
        <Search className="w-3.5 h-3.5 shrink-0" />
        <span>Search all chats</span>
      </button>
      </>
      )}
      </div>
      </div>

      <OverlayScrollbar scrollRef={scrollRef} />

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

    </div>
  );
}
