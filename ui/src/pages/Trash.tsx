import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Check, CornerDownRight, Eye, Loader2, RotateCcw, Trash2, X } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";

import PageShell from "@/components/PageShell";
import { SELECTION_BAR_CONTAINER, SelectionAction, SelectionCount } from "@/components/SelectionBar";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { useProject } from "@/contexts/ProjectContext";
import { useSession } from "@/contexts/SessionContext";
import { useTrashAction } from "@/contexts/TrashActionContext";
import { useGateway } from "@/gateway/hooks";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { useRecentProjects } from "@/hooks/useRecentProjects";
import {
  isChatTrashLifecycleAction,
  listAllTrashedChats,
  listTrashedChats,
  permanentlyDeleteChat,
  prepareTrashedChatForView,
  restoreChatFromTrash,
  type TrashProjectCount,
  type TrashedChat,
} from "@/lib/chat-trash";
import { projectTreeRows } from "@/lib/project-tree";
import { nextSidebarChatSelection, sidebarChatRange } from "@/lib/sidebar-chat-selection";
import {
  errorMessage,
  showPersistentTrashError,
} from "@/lib/trash-notifications";
import { cn } from "@/lib/utils";
import { DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME } from "@/monitors/projects";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

type TrashPageData = {
  scopeKey: string;
  sessions: TrashedChat[];
  total: number;
  nextSkip: number;
  projectCounts: TrashProjectCount[];
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
};

type BulkTarget = {
  action: "restore" | "purge";
  projectId: string;
  name: string;
  count: number;
  forceTrashGeneration: boolean;
};

type SelectionTarget = {
  action: "restore" | "purge";
  chats: TrashedChat[];
  forceTrashGeneration: boolean;
};

type PurgeTarget = {
  chat: TrashedChat;
  forceTrashGeneration: boolean;
};

type EverythingTarget = {
  count: number;
  forceTrashGeneration: boolean;
};

const PAGE_SIZE = 30;
const PRELOAD_MARGIN_PX = 500;
const RESPONSIVE_ACTION_FOOTER_CLASS = "sm:flex-wrap sm:gap-2 sm:space-x-0";
const PRIMARY_DESTRUCTIVE_ACTION_CLASS =
  "max-w-full whitespace-normal bg-destructive text-center text-destructive-foreground hover:bg-destructive/90";

const TRASH_ASSIST_DEF = defineAssist({
  id: "trash",
  title: "Trash",
  coverage: {
    level: "partial",
    notes:
      "The assistant can restore an exact trashed chat and, after explicit confirmation, permanently delete it. " +
      "Choosing rows, previewing deleted chats and running project or selection bulk actions are done on the page.",
  },
  summary:
    "Trash follows the project scope selected in the global header, including All projects, and groups deleted " +
    "chats by project. The operator can preview, restore or permanently " +
    "delete one chat, a selection or a complete filtered project group, and under All projects can delete " +
    "everything in Trash with the button under the page title. Restoring or deleting a parent includes " +
    "its linked child chats, and generation conflicts stop the action rather than touching a newer chat.",
  skills: ["ui-trash"],
  panel: {
    title: "Trash",
    placeholder: "Ask about restoring or deleting chats…",
  },
  prompts: [
    {
      id: "restore-chat",
      label: "Restore a deleted chat",
      mode: "draft",
      prompt: "Help me restore this deleted chat: ",
    },
    {
      id: "explain-trash-safety",
      label: "How is deletion kept safe?",
      prompt: "Explain how restore and permanent deletion protect chat history and linked child chats.",
    },
  ],
});

function emptyPage(scopeKey: string, loading = false): TrashPageData {
  return {
    scopeKey,
    sessions: [],
    total: 0,
    nextSkip: 0,
    projectCounts: [],
    loading,
    loadingMore: false,
    error: null,
  };
}

function deletedLabel(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Deleted recently";
  return `Deleted ${date.toLocaleString()}`;
}

function chatCountLabel(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? "chat" : "chats"}`;
}

function ForceDeleteBrokenChatsOption({
  id,
  checked,
  onCheckedChange,
}: {
  id: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const descriptionId = `${id}-description`;

  return (
    <label
      htmlFor={id}
      className="flex cursor-pointer items-start gap-3 rounded-lg bg-muted/40 p-3"
    >
      <Checkbox
        id={id}
        checked={checked}
        aria-label="Force delete broken chats"
        aria-describedby={descriptionId}
        className="mt-0.5"
        onCheckedChange={(value) => onCheckedChange(value === true)}
      />
      <div className="min-w-0">
        <span className="text-sm font-medium text-foreground">
          Force delete broken chats
        </span>
        <span id={descriptionId} className="mt-0.5 block text-xs text-muted-foreground">
          Use only when Trash details are broken. This removes captured trashed versions while preserving different current chats at reused keys.
        </span>
      </div>
    </label>
  );
}

export default function Trash() {
  useAssistDefinition(TRASH_ASSIST_DEF, "page");
  const gateway = useGateway();
  const {
    completionEpoch: trashActionCompletionEpoch,
    running: trashActionRunning,
    runTrashAction,
  } = useTrashAction();
  const navigate = useNavigate();
  const { continueSession } = useSession();
  const {
    enabled: projectsEnabled,
    projects,
    selectedProject,
    ready: projectScopeReady,
    allProjects,
    scopeProjectId,
    lastProjectId,
    pinnedProjectIds,
  } = useProject();
  const recentProjectUsage = useRecentProjects();
  const scopeKey = !projectScopeReady
    ? "pending"
    : scopeProjectId
      ? `project:${scopeProjectId}`
      : "all-projects";
  const [page, setPage] = useState<TrashPageData>(() => emptyPage(scopeKey, true));
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [busyProjectId, setBusyProjectId] = useState<string | null>(null);
  const [busyProjectAction, setBusyProjectAction] = useState<BulkTarget["action"] | null>(null);
  const [selectionBusyAction, setSelectionBusyAction] = useState<SelectionTarget["action"] | null>(null);
  const [purgeTarget, setPurgeTarget] = useState<PurgeTarget | null>(null);
  const [bulkTarget, setBulkTarget] = useState<BulkTarget | null>(null);
  const [everythingTarget, setEverythingTarget] = useState<EverythingTarget | null>(null);
  const [deletingEverything, setDeletingEverything] = useState(false);
  const [selectionTarget, setSelectionTarget] = useState<SelectionTarget | null>(null);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const requestGeneration = useRef(0);
  const loadingMoreRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const selectionDragRef = useRef<{ selecting: boolean } | null>(null);
  const suppressSelectionClickRef = useRef<string | null>(null);
  const selectionAnchorRef = useRef<string | null>(null);
  const eventRefreshTimerRef = useRef<number | null>(null);
  const observedTrashActionCompletionRef = useRef(trashActionCompletionEpoch);

  const projectNames = useMemo(() => {
    const names = new Map(projects.map((project) => [project.id, project.name]));
    if (!names.has(DEFAULT_PROJECT_ID)) names.set(DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME);
    if (selectedProject) names.set(selectedProject.id, selectedProject.name);
    return names;
  }, [projects, selectedProject]);

  const currentProjectName = projectNames.get(lastProjectId) ?? "Current project";
  const data = page.scopeKey === scopeKey ? page : emptyPage(scopeKey, true);
  const selectedChats = useMemo(
    () => data.sessions.filter((chat) => selectedKeys.has(chat.sessionKey)),
    [data.sessions, selectedKeys],
  );
  const actionInProgress = trashActionRunning
    || deletingEverything
    || busyProjectId !== null
    || busyKey !== null
    || selectionBusyAction !== null;
  const actionInProgressRef = useRef(actionInProgress);
  actionInProgressRef.current = actionInProgress;

  const loadFirstPage = useCallback(async (showLoading = true) => {
    const generation = ++requestGeneration.current;
    loadingMoreRef.current = false;
    selectionAnchorRef.current = null;
    setSelectedKeys(new Set());
    setPage((previous) => {
      if (!showLoading && previous.scopeKey === scopeKey) {
        return { ...previous, loadingMore: false, error: null };
      }
      return emptyPage(scopeKey, true);
    });
    if (!projectScopeReady) return;
    try {
      const result = await listTrashedChats(gateway, {
        projectId: scopeProjectId,
        limit: PAGE_SIZE,
        skip: 0,
      });
      if (generation !== requestGeneration.current) return;
      setPage({
        scopeKey,
        sessions: result.sessions,
        total: result.total,
        nextSkip: result.sessions.length,
        projectCounts: result.projectCounts,
        loading: false,
        loadingMore: false,
        error: null,
      });
    } catch (loadError) {
      if (generation !== requestGeneration.current) return;
      const message = loadError instanceof Error ? loadError.message : "Trash could not be loaded.";
      setPage((previous) => previous.scopeKey === scopeKey
        ? { ...previous, loading: false, loadingMore: false, error: message }
        : { ...emptyPage(scopeKey), error: message });
    }
  }, [gateway, projectScopeReady, scopeKey, scopeProjectId]);

  const loadMore = useCallback(async () => {
    if (
      loadingMoreRef.current
      || data.loading
      || data.loadingMore
      || data.nextSkip >= data.total
    ) return;

    loadingMoreRef.current = true;
    const generation = ++requestGeneration.current;
    const skip = data.nextSkip;
    setPage((previous) => previous.scopeKey === scopeKey
      ? { ...previous, loadingMore: true, error: null }
      : previous);
    try {
      const result = await listTrashedChats(gateway, {
        projectId: scopeProjectId,
        limit: PAGE_SIZE,
        skip,
      });
      if (generation !== requestGeneration.current) return;
      setPage((previous) => {
        if (previous.scopeKey !== scopeKey) return previous;
        const seen = new Set(previous.sessions.map((chat) => chat.sessionKey));
        const nextSessions = result.sessions.filter((chat) => !seen.has(chat.sessionKey));
        return {
          ...previous,
          sessions: [...previous.sessions, ...nextSessions],
          total: result.total,
          nextSkip: result.sessions.length === 0
            ? result.total
            : Math.min(result.total, previous.nextSkip + result.sessions.length),
          projectCounts: result.projectCounts,
          loading: false,
          loadingMore: false,
          error: null,
        };
      });
    } catch (loadError) {
      if (generation !== requestGeneration.current) return;
      const message = loadError instanceof Error ? loadError.message : "More chats could not be loaded.";
      setPage((previous) => previous.scopeKey === scopeKey
        ? { ...previous, loadingMore: false, error: message }
        : previous);
    } finally {
      if (generation === requestGeneration.current) loadingMoreRef.current = false;
    }
  }, [data, gateway, scopeKey, scopeProjectId]);

  useEffect(() => {
    void loadFirstPage();
  }, [loadFirstPage]);

  useEffect(() => {
    if (observedTrashActionCompletionRef.current === trashActionCompletionEpoch) return;
    observedTrashActionCompletionRef.current = trashActionCompletionEpoch;
    void loadFirstPage(false);
  }, [loadFirstPage, trashActionCompletionEpoch]);

  useEffect(() => {
    const endSelectionDrag = () => {
      selectionDragRef.current = null;
      window.setTimeout(() => { suppressSelectionClickRef.current = null; }, 0);
    };
    window.addEventListener("pointerup", endSelectionDrag);
    window.addEventListener("pointercancel", endSelectionDrag);
    window.addEventListener("blur", endSelectionDrag);
    return () => {
      window.removeEventListener("pointerup", endSelectionDrag);
      window.removeEventListener("pointercancel", endSelectionDrag);
      window.removeEventListener("blur", endSelectionDrag);
    };
  }, []);

  const queueEventRefresh = useCallback(() => {
    if (actionInProgressRef.current) return;
    if (eventRefreshTimerRef.current !== null) window.clearTimeout(eventRefreshTimerRef.current);
    eventRefreshTimerRef.current = window.setTimeout(() => {
      eventRefreshTimerRef.current = null;
      if (!actionInProgressRef.current) void loadFirstPage(false);
    }, 150);
  }, [loadFirstPage]);

  useEffect(() => () => {
    if (eventRefreshTimerRef.current !== null) window.clearTimeout(eventRefreshTimerRef.current);
  }, []);

  useOrchestrationEvents(useCallback((event) => {
    const action = event.payload?.action;
    if (
      event.type === "session_index.updated"
      && (isChatTrashLifecycleAction(action) || action === "project" || action === "title")
    ) {
      queueEventRefresh();
    }
  }, [queueEventRefresh]));

  const hasMore = data.nextSkip < data.total;

  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !hasMore || data.loading || data.loadingMore || data.error) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) void loadMore();
      },
      { root: scrollRef.current, rootMargin: `${PRELOAD_MARGIN_PX}px` },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [data.error, data.loading, data.loadingMore, hasMore, loadMore]);

  useEffect(() => {
    if (!hasMore || data.loading || data.loadingMore || data.error) return;
    const frame = window.requestAnimationFrame(() => {
      const root = scrollRef.current;
      const sentinel = sentinelRef.current;
      if (!root || !sentinel) return;
      const rootBottom = root.getBoundingClientRect().bottom;
      if (sentinel.getBoundingClientRect().top <= rootBottom + PRELOAD_MARGIN_PX) {
        void loadMore();
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [data.error, data.loading, data.loadingMore, data.sessions.length, hasMore, loadMore]);

  // Groups in the project tree's order, so a sub-project's chats follow its
  // parent's. The groups are not indented: a parent with nothing in the bin
  // has no group to sit under.
  const projectOrderById = useMemo(() => new Map(
    projectTreeRows(projects, pinnedProjectIds, recentProjectUsage)
      .map((row, index) => [row.project.id, index]),
  ), [pinnedProjectIds, projects, recentProjectUsage]);

  const grouped = useMemo(() => {
    const groups = new Map<string, TrashedChat[]>();
    for (const chat of data.sessions) {
      const group = groups.get(chat.projectId) ?? [];
      group.push(chat);
      groups.set(chat.projectId, group);
    }
    return [...groups.entries()].sort(([projectA], [projectB]) => {
      const orderA = projectOrderById.get(projectA) ?? Number.MAX_SAFE_INTEGER;
      const orderB = projectOrderById.get(projectB) ?? Number.MAX_SAFE_INTEGER;
      if (orderA !== orderB) return orderA - orderB;
      return (projectNames.get(projectA) ?? "Deleted project")
        .localeCompare(projectNames.get(projectB) ?? "Deleted project");
    });
  }, [data.sessions, projectNames, projectOrderById]);

  const projectTrashCounts = useMemo(
    () => new Map(data.projectCounts.map((entry) => [entry.projectId, entry.count])),
    [data.projectCounts],
  );

  const selectionOrder = useMemo(
    () => grouped.flatMap(([, chats]) => chats.map((chat) => chat.sessionKey)),
    [grouped],
  );

  const setChatSelected = useCallback((sessionKey: string, selected: boolean) => {
    setSelectedKeys((previous) => {
      if (previous.has(sessionKey) === selected) return previous;
      const next = new Set(previous);
      if (selected) next.add(sessionKey);
      else next.delete(sessionKey);
      return next;
    });
  }, []);

  const beginSelectionDrag = useCallback((
    event: ReactPointerEvent<HTMLButtonElement>,
    sessionKey: string,
    selected: boolean,
  ) => {
    if (
      event.pointerType === "touch"
      || event.button > 0
      || event.shiftKey
      || event.ctrlKey
      || event.metaKey
    ) return;
    event.preventDefault();
    const selecting = !selected;
    selectionDragRef.current = { selecting };
    suppressSelectionClickRef.current = sessionKey;
    selectionAnchorRef.current = sessionKey;
    setChatSelected(sessionKey, selecting);
  }, [setChatSelected]);

  const continueSelectionDrag = useCallback((
    event: ReactPointerEvent<HTMLButtonElement>,
    sessionKey: string,
  ) => {
    const drag = selectionDragRef.current;
    if (!drag || event.pointerType === "touch" || ((event.buttons || 1) & 1) === 0) return;
    event.preventDefault();
    suppressSelectionClickRef.current = sessionKey;
    setChatSelected(sessionKey, drag.selecting);
  }, [setChatSelected]);

  const clickSelection = useCallback((
    event: ReactMouseEvent<HTMLElement>,
    sessionKey: string,
  ) => {
    if (suppressSelectionClickRef.current === sessionKey) {
      suppressSelectionClickRef.current = null;
      return;
    }
    const anchorKey = selectionAnchorRef.current;
    setSelectedKeys((previous) => nextSidebarChatSelection({
      selectedKeys: previous,
      selectionOrder,
      sessionKey,
      anchorKey,
      shiftKey: event.shiftKey,
    }));
    // The same rule as the sidebar list: a shift-range adds to the selection and
    // keeps the anchor, every other click toggles the row and moves it.
    if (!(event.shiftKey && sidebarChatRange(selectionOrder, anchorKey, sessionKey))) {
      selectionAnchorRef.current = sessionKey;
    }
  }, [selectionOrder]);

  const clearSelection = useCallback(() => {
    selectionAnchorRef.current = null;
    setSelectedKeys(new Set());
  }, []);

  const viewChat = useCallback(async (chat: TrashedChat) => {
    actionInProgressRef.current = true;
    setBusyKey(chat.sessionKey);
    try {
      await prepareTrashedChatForView(gateway, chat);
      await continueSession(chat.sessionKey);
      navigate(`/chat/${chat.sessionKey.split(":").join("/")}`);
    } catch (viewError) {
      showPersistentTrashError(errorMessage(viewError, "The trashed chat could not be opened."));
      setBusyKey(null);
    }
  }, [continueSession, gateway, navigate]);

  const restore = useCallback(async (chat: TrashedChat) => {
    actionInProgressRef.current = true;
    setBusyKey(chat.sessionKey);
    try {
      await restoreChatFromTrash(gateway, chat);
      toast.success("Chat restored");
    } catch (restoreError) {
      showPersistentTrashError(errorMessage(restoreError, "The chat could not be restored."));
    } finally {
      await loadFirstPage(false);
      setBusyKey(null);
    }
  }, [gateway, loadFirstPage]);

  const purge = useCallback(async () => {
    if (!purgeTarget) return;
    const { chat, forceTrashGeneration } = purgeTarget;
    setPurgeTarget(null);
    actionInProgressRef.current = true;
    setBusyKey(chat.sessionKey);
    try {
      await (forceTrashGeneration
        ? permanentlyDeleteChat(gateway, chat, { forceTrashGeneration: true })
        : permanentlyDeleteChat(gateway, chat));
      toast.success(forceTrashGeneration
        ? "Broken Trash record permanently deleted"
        : "Chat permanently deleted");
    } catch (purgeError) {
      showPersistentTrashError(errorMessage(purgeError, "The chat could not be permanently deleted."));
    } finally {
      await loadFirstPage(false);
      setBusyKey(null);
    }
  }, [gateway, loadFirstPage, purgeTarget]);

  const runBulkAction = useCallback(async () => {
    if (!bulkTarget) return;
    const target = bulkTarget;
    setBulkTarget(null);
    actionInProgressRef.current = true;
    setBusyProjectId(target.projectId);
    setBusyProjectAction(target.action);
    try {
      const completeGroup = await listAllTrashedChats(gateway, { projectId: target.projectId });
      await (target.forceTrashGeneration
        ? runTrashAction(target.action, completeGroup.sessions, { forceTrashGeneration: true })
        : runTrashAction(target.action, completeGroup.sessions));
    } catch (bulkError) {
      const fallback = target.action === "restore"
        ? "The project chats could not all be restored."
        : "The project chats could not all be permanently deleted.";
      showPersistentTrashError(errorMessage(bulkError, fallback));
      await loadFirstPage(false);
    } finally {
      setBusyProjectId(null);
      setBusyProjectAction(null);
    }
  }, [bulkTarget, gateway, loadFirstPage, runTrashAction]);

  // One listing across every project, then the same sequential purge path the
  // per-project Delete all uses, so partial failures are reported the same way.
  const runDeleteEverything = useCallback(async () => {
    if (!everythingTarget) return;
    const target = everythingTarget;
    setEverythingTarget(null);
    actionInProgressRef.current = true;
    setDeletingEverything(true);
    try {
      const everything = await listAllTrashedChats(gateway);
      await (target.forceTrashGeneration
        ? runTrashAction("purge", everything.sessions, { forceTrashGeneration: true })
        : runTrashAction("purge", everything.sessions));
    } catch (deleteError) {
      showPersistentTrashError(errorMessage(deleteError, "Trash could not all be permanently deleted."));
      await loadFirstPage(false);
    } finally {
      setDeletingEverything(false);
    }
  }, [everythingTarget, gateway, loadFirstPage, runTrashAction]);

  const runSelectionAction = useCallback(async () => {
    if (!selectionTarget) return;
    const target = selectionTarget;
    setSelectionTarget(null);
    actionInProgressRef.current = true;
    setSelectionBusyAction(target.action);
    try {
      await (target.forceTrashGeneration
        ? runTrashAction(target.action, target.chats, { forceTrashGeneration: true })
        : runTrashAction(target.action, target.chats));
    } catch (selectionError) {
      const fallback = target.action === "restore"
        ? "The selected chats could not all be restored."
        : "The selected chats could not all be permanently deleted.";
      showPersistentTrashError(errorMessage(selectionError, fallback));
      await loadFirstPage(false);
    } finally {
      setSelectionBusyAction(null);
    }
  }, [loadFirstPage, runTrashAction, selectionTarget]);

  // The sticky row is the page's first header row, under the status corner at the column's top right: it ends at
  // --page-gutter-end, which clears the search button and the bell (index.css), and is the corner's own height so
  // the icons centre on it (B49). It holds the title and, while chats are selected, the selection bar. It is one
  // line at every width, never wrapping, so choosing a chat never moves the list (Frank, 2026-11-17: at 820px the
  // three actions wrapped onto two more lines and pushed it down 60px). The title gives way first and ends in an
  // ellipsis; the actions are icons, and take their words beside them only once the row is 44rem wide
  // (SELECTION_BAR_CONTAINER); the count is never cut.
  const stickyHeader = (
    <div className="border-b border-border/50 pl-[var(--page-gutter)] pr-[var(--page-gutter-end)]">
      <div className={cn(
        "flex min-h-[var(--subtab-height)] w-full items-center justify-between gap-x-4 py-[var(--shell-bell-top)]",
        SELECTION_BAR_CONTAINER,
      )}>
        <div className="min-w-0 truncate text-xs text-muted-foreground" aria-live="polite">
          <span className="mr-2 font-semibold text-destructive">Trash</span>
          <span className="font-medium text-foreground">
            {!projectsEnabled
              ? null
              : allProjects
                ? "All projects"
                : currentProjectName}
          </span>
          {!data.loading ? <span className="ml-2 tabular-nums">{chatCountLabel(data.total)}</span> : null}
        </div>
        {selectedChats.length > 0 ? (
          <div className="flex shrink-0 items-center gap-1" data-selection-bar="trash">
            <SelectionCount count={selectedChats.length} className="mr-1 text-xs font-medium text-foreground" />
            <SelectionAction
              icon={RotateCcw}
              busy={selectionBusyAction === "restore"}
              label={`Restore selection (${selectedChats.length})`}
              text="Restore selection"
              disabled={actionInProgress}
              onClick={() => setSelectionTarget({
                action: "restore",
                chats: selectedChats,
                forceTrashGeneration: false,
              })}
            />
            <SelectionAction
              icon={Trash2}
              busy={selectionBusyAction === "purge"}
              destructive
              label={`Delete selection (${selectedChats.length})`}
              text="Delete selection"
              disabled={actionInProgress}
              onClick={() => setSelectionTarget({
                action: "purge",
                chats: selectedChats,
                forceTrashGeneration: false,
              })}
            />
            <SelectionAction
              icon={X}
              label="Clear selection"
              text="Clear selection"
              disabled={actionInProgress}
              onClick={clearSelection}
            />
          </div>
        ) : null}
      </div>
    </div>
  );

  // Delete everything stands under the title, at the left where the eye starts (Frank, 2026-11-17: it was at the
  // right, hidden behind the corner's icons). It scrolls away with the page: it is rarely wanted, and the sticky
  // row keeps only what a long list needs. Its row keeps its height while chats are selected, so choosing a
  // chat never moves the list.
  const deleteEverythingRow = projectsEnabled && allProjects ? (
    <div className="flex min-h-[3.25rem] items-center px-[var(--page-gutter)] pt-2 sm:min-h-10">
      {selectedChats.length === 0 ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="-ml-2.5 h-11 px-2.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive sm:h-8"
          disabled={actionInProgress || data.loading || data.total === 0}
          onClick={() => setEverythingTarget({
            count: data.total,
            forceTrashGeneration: false,
          })}
        >
          {deletingEverything
            ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
            : <Trash2 className="h-3.5 w-3.5" />}
          Delete everything
        </Button>
      ) : null}
    </div>
  ) : null;

  return (
    <PageShell
      padding="p-0"
      stickyHeader={stickyHeader}
      pageHeader={deleteEverythingRow}
      fullBleedHeader
      scrollRef={scrollRef}
    >
      <div
        className="mx-auto w-full max-w-6xl px-[var(--page-gutter)] py-4 sm:py-6"
        aria-busy={data.loading || data.loadingMore}
        data-assist-surface="Trash"
      >
        {data.loading && data.sessions.length === 0 ? (
          <div className="flex min-h-48 items-center justify-center text-muted-foreground">
            <Loader2 className="h-5 w-5 animate-spin" aria-label="Loading Trash" />
          </div>
        ) : data.error && data.sessions.length === 0 ? (
          <div className="flex min-h-48 flex-col items-center justify-center gap-3 text-center">
            <p className="text-sm text-destructive">{data.error}</p>
            <Button size="sm" variant="outline" className="h-8 px-3 text-xs" onClick={() => void loadFirstPage()}>
              Try again
            </Button>
          </div>
        ) : data.sessions.length === 0 ? (
          <div className="flex min-h-48 flex-col items-center justify-center px-4 text-center">
            <Trash2 className="mb-3 h-6 w-6 text-muted-foreground/70" />
            <p className="text-sm font-medium text-foreground">
              {!projectsEnabled || allProjects ? "Trash is empty" : "No deleted chats in this project"}
            </p>
            <p className="mt-1 max-w-md text-xs text-muted-foreground">
              Deleted chats stay here until they are restored or permanently deleted.
            </p>
          </div>
        ) : (
          <div className="space-y-7">
            {grouped.map(([projectId, chats]) => {
              const projectName = projectNames.get(projectId) ?? "Deleted project";
              const projectCount = projectTrashCounts.get(projectId) ?? chats.length;
              const projectBusy = busyProjectId === projectId || deletingEverything;
              return (
                <section key={projectId} aria-labelledby={`trash-project-${projectId}`}>
                  {/* One line whose height is the buttons' own (44px on a phone, which the buttons are, else 36px), so
                      the buttons leaving while chats are selected never moves the list (Frank, 2026-11-17). The name
                      ends in an ellipsis rather than pushing them onto a second line. */}
                  <div className="mb-1 flex min-h-11 items-center justify-between gap-2 sm:min-h-9">
                    <div className="flex min-w-0 flex-1 items-baseline gap-2">
                      <h2 id={`trash-project-${projectId}`} className="truncate text-sm font-semibold text-foreground">
                        {projectName}
                      </h2>
                      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                        {projectCount.toLocaleString()}
                      </span>
                    </div>
                    {selectedChats.length === 0 ? <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-11 px-2.5 text-xs sm:h-8"
                        disabled={actionInProgress}
                        onClick={() => setBulkTarget({
                          action: "restore",
                          projectId,
                          name: projectName,
                          count: projectCount,
                          forceTrashGeneration: false,
                        })}
                      >
                        {projectBusy && busyProjectAction === "restore"
                          ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          : <RotateCcw className="h-3.5 w-3.5" />}
                        Restore all
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-11 px-2.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive sm:h-8"
                        disabled={actionInProgress}
                        onClick={() => setBulkTarget({
                          action: "purge",
                          projectId,
                          name: projectName,
                          count: projectCount,
                          forceTrashGeneration: false,
                        })}
                      >
                        {projectBusy && busyProjectAction === "purge"
                          ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          : <Trash2 className="h-3.5 w-3.5" />}
                        Delete all
                      </Button>
                    </div> : null}
                  </div>
                  <div className="divide-y divide-border/40">
                    {chats.map((chat) => {
                      const selected = selectedKeys.has(chat.sessionKey);
                      const busy = busyKey === chat.sessionKey
                        || projectBusy
                        || (selectionBusyAction !== null && selected);
                      return (
                        <div
                          key={chat.sessionKey}
                          className={`flex min-h-14 cursor-default items-center gap-2 py-2 transition-colors [content-visibility:auto] [contain-intrinsic-size:0_56px] ${
                            selected ? "bg-accent/40" : ""
                          }`}
                          aria-selected={selected}
                          onClick={(event) => {
                            const target = event.target as HTMLElement;
                            if (target.closest("button, a")) return;
                            clickSelection(event, chat.sessionKey);
                          }}
                        >
                          <button
                            type="button"
                            role="checkbox"
                            aria-checked={selected}
                            aria-label={`${selected ? "Deselect" : "Select"} ${chat.title?.trim() || "untitled chat"}`}
                            className="flex h-11 w-11 shrink-0 touch-none select-none items-center justify-center rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 sm:h-8 sm:w-8"
                            disabled={actionInProgress}
                            onPointerDown={(event) => beginSelectionDrag(event, chat.sessionKey, selected)}
                            onPointerEnter={(event) => continueSelectionDrag(event, chat.sessionKey)}
                            onClick={(event) => clickSelection(event, chat.sessionKey)}
                          >
                            <span className={`flex h-4 w-4 items-center justify-center rounded-[4px] border transition-colors ${
                              selected
                                ? "border-primary bg-primary text-primary-foreground"
                                : "border-[hsl(var(--switch-off))] bg-background"
                            }`}>
                              {selected ? <Check className="h-3.5 w-3.5" /> : null}
                            </span>
                          </button>
                          {chat.parentKey ? (
                            <CornerDownRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground/60" aria-label="Linked child chat" />
                          ) : null}
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-medium text-foreground">
                              {chat.title?.trim() || "Untitled chat"}
                            </p>
                            <p className="mt-0.5 truncate text-xs text-muted-foreground">
                              {chat.parentKey ? "Linked chat · " : ""}{chat.agentId} · {deletedLabel(chat.deletedAt)}
                            </p>
                          </div>
                          <div className="relative flex shrink-0 items-center">
                            <div
                              aria-hidden={busy}
                              className={`flex items-center gap-0.5 transition-opacity duration-150 ease-out motion-reduce:transition-none ${
                                busy ? "pointer-events-none opacity-0" : "opacity-100"
                              }`}
                            >
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className="h-11 w-11 sm:h-8 sm:w-8"
                                aria-label={`View ${chat.title?.trim() || "untitled chat"}`}
                                title="View"
                                disabled={actionInProgress}
                                onClick={() => void viewChat(chat)}
                              >
                                <Eye className="h-4 w-4" />
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className="h-11 w-11 sm:h-8 sm:w-8"
                                aria-label={`Restore ${chat.title?.trim() || "untitled chat"}`}
                                title="Restore"
                                disabled={actionInProgress}
                                onClick={() => void restore(chat)}
                              >
                                <RotateCcw className="h-4 w-4" />
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className="h-11 w-11 text-destructive hover:bg-destructive/10 hover:text-destructive sm:h-8 sm:w-8"
                                aria-label={`Delete ${chat.title?.trim() || "untitled chat"} permanently`}
                                title="Delete permanently"
                                disabled={actionInProgress}
                                onClick={() => setPurgeTarget({
                                  chat,
                                  forceTrashGeneration: false,
                                })}
                              >
                                <Trash2 className="h-4 w-4" />
                              </Button>
                            </div>
                            <div
                              aria-hidden={!busy}
                              className={`pointer-events-none absolute inset-0 flex items-center justify-center text-muted-foreground transition-opacity duration-150 ease-out motion-reduce:transition-none ${
                                busy ? "opacity-100" : "opacity-0"
                              }`}
                            >
                              <Loader2
                                className={`h-4 w-4 motion-reduce:animate-none ${busy ? "animate-spin" : ""}`}
                                aria-label={busy ? "Working" : undefined}
                              />
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              );
            })}

            <div ref={sentinelRef} className="h-px w-full" aria-hidden="true" />
            {data.loadingMore ? (
              <div className="flex justify-center py-4 text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" aria-label="Loading more deleted chats" />
              </div>
            ) : data.error && hasMore ? (
              <div className="flex items-center justify-center gap-2 py-4 text-xs text-destructive">
                <span>{data.error}</span>
                <Button size="sm" variant="ghost" className="h-8 px-2 text-xs" onClick={() => void loadMore()}>
                  Try again
                </Button>
              </div>
            ) : null}
          </div>
        )}
      </div>

      <AlertDialog open={purgeTarget !== null} onOpenChange={(open) => { if (!open) setPurgeTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete chat permanently?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently deletes “{purgeTarget?.chat.title?.trim() || "Untitled chat"}”, every linked child chat, their session records and transcript files. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <ForceDeleteBrokenChatsOption
            id="force-delete-chat"
            checked={purgeTarget?.forceTrashGeneration === true}
            onCheckedChange={(checked) => setPurgeTarget((current) => current
              ? { ...current, forceTrashGeneration: checked }
              : current)}
          />
          <AlertDialogFooter className={RESPONSIVE_ACTION_FOOTER_CLASS}>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => void purge()}
              className={PRIMARY_DESTRUCTIVE_ACTION_CLASS}
            >
              Delete permanently
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={bulkTarget !== null} onOpenChange={(open) => { if (!open) setBulkTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {bulkTarget?.action === "purge" ? "Delete all chats permanently?" : "Restore all chats?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {bulkTarget?.action === "purge"
                ? `Permanently delete all ${chatCountLabel(bulkTarget?.count ?? 0)} in ${bulkTarget?.name ?? "this project"}, including linked child chats, session records and transcript files. This cannot be undone.`
                : `Restore all ${chatCountLabel(bulkTarget?.count ?? 0)} in ${bulkTarget?.name ?? "this project"}. They will return to the chat list and search index.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {bulkTarget?.action === "purge" ? (
            <ForceDeleteBrokenChatsOption
              id="force-delete-project-chats"
              checked={bulkTarget.forceTrashGeneration}
              onCheckedChange={(checked) => setBulkTarget((current) => current
                ? { ...current, forceTrashGeneration: checked }
                : current)}
            />
          ) : null}
          <AlertDialogFooter className={RESPONSIVE_ACTION_FOOTER_CLASS}>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => void runBulkAction()}
              className={bulkTarget?.action === "purge"
                ? PRIMARY_DESTRUCTIVE_ACTION_CLASS
                : undefined}
            >
              {bulkTarget?.action === "purge" ? "Delete all permanently" : "Restore all"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={everythingTarget !== null}
        onOpenChange={(open) => { if (!open) setEverythingTarget(null); }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete everything in Trash permanently?</AlertDialogTitle>
            <AlertDialogDescription>
              {`This permanently deletes all ${chatCountLabel(everythingTarget?.count ?? 0)} in Trash across every project, including linked child chats, session records and transcript files. This cannot be undone.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <ForceDeleteBrokenChatsOption
            id="force-delete-everything"
            checked={everythingTarget?.forceTrashGeneration === true}
            onCheckedChange={(checked) => setEverythingTarget((current) => current
              ? { ...current, forceTrashGeneration: checked }
              : current)}
          />
          <AlertDialogFooter className={RESPONSIVE_ACTION_FOOTER_CLASS}>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => void runDeleteEverything()}
              className={PRIMARY_DESTRUCTIVE_ACTION_CLASS}
            >
              Delete everything permanently
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={selectionTarget !== null}
        onOpenChange={(open) => { if (!open) setSelectionTarget(null); }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {selectionTarget?.action === "purge"
                ? "Delete selected chats permanently?"
                : "Restore selected chats?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {selectionTarget?.action === "purge"
                ? `Permanently delete ${chatCountLabel(selectionTarget?.chats.length ?? 0)} and any linked child chats, including their session records and transcript files. This cannot be undone.`
                : `Restore ${chatCountLabel(selectionTarget?.chats.length ?? 0)} and any linked child chats. They will return to the chat list and search index.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {selectionTarget?.action === "purge" ? (
            <ForceDeleteBrokenChatsOption
              id="force-delete-selected-chats"
              checked={selectionTarget.forceTrashGeneration}
              onCheckedChange={(checked) => setSelectionTarget((current) => current
                ? { ...current, forceTrashGeneration: checked }
                : current)}
            />
          ) : null}
          <AlertDialogFooter className={RESPONSIVE_ACTION_FOOTER_CLASS}>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => void runSelectionAction()}
              className={selectionTarget?.action === "purge"
                ? PRIMARY_DESTRUCTIVE_ACTION_CLASS
                : undefined}
            >
              {selectionTarget?.action === "purge" ? "Delete selection permanently" : "Restore selection"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </PageShell>
  );
}
