import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Check, CornerDownRight, Eye, Loader2, RotateCcw, Trash2 } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";

import PageShell from "@/components/PageShell";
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { useProject } from "@/contexts/ProjectContext";
import { useSession } from "@/contexts/SessionContext";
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
  trashSubtreeRoots,
  type TrashProjectCount,
  type TrashedChat,
} from "@/lib/chat-trash";
import { orderProjectsByPinned } from "@/lib/project-ordering";
import {
  describeTrashFailures,
  errorMessage,
  showPersistentTrashError,
  type TrashOperationFailure,
} from "@/lib/trash-notifications";
import { DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME } from "@/monitors/projects";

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
};

type SelectionTarget = {
  action: "restore" | "purge";
  chats: TrashedChat[];
};

type TrashActionProgress = {
  action: "restore" | "purge";
  completed: number;
  total: number;
  currentTitle: string;
  cancelRequested: boolean;
};

type TrashActionResult = {
  affected: number;
  failures: TrashOperationFailure[];
  cancelled: boolean;
  completed: number;
  total: number;
};

const PAGE_SIZE = 30;
const PRELOAD_MARGIN_PX = 500;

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

export default function Trash() {
  const gateway = useGateway();
  const navigate = useNavigate();
  const { continueSession } = useSession();
  const {
    projects,
    selectedProject,
    selectedProjectId,
    pinnedProjectIds,
  } = useProject();
  const recentProjectUsage = useRecentProjects();
  const [showAllProjects, setShowAllProjects] = useState(true);
  const scopeProjectId = showAllProjects ? undefined : selectedProjectId;
  const scopeKey = showAllProjects ? "all-projects" : `project:${selectedProjectId}`;
  const [page, setPage] = useState<TrashPageData>(() => emptyPage(scopeKey, true));
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [busyProjectId, setBusyProjectId] = useState<string | null>(null);
  const [busyProjectAction, setBusyProjectAction] = useState<BulkTarget["action"] | null>(null);
  const [selectionBusyAction, setSelectionBusyAction] = useState<SelectionTarget["action"] | null>(null);
  const [purgeTarget, setPurgeTarget] = useState<TrashedChat | null>(null);
  const [bulkTarget, setBulkTarget] = useState<BulkTarget | null>(null);
  const [selectionTarget, setSelectionTarget] = useState<SelectionTarget | null>(null);
  const [actionProgress, setActionProgress] = useState<TrashActionProgress | null>(null);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const requestGeneration = useRef(0);
  const loadingMoreRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const selectionDragRef = useRef<{ selecting: boolean } | null>(null);
  const suppressSelectionClickRef = useRef<string | null>(null);
  const selectionAnchorRef = useRef<string | null>(null);
  const eventRefreshTimerRef = useRef<number | null>(null);
  const actionCancelRequestedRef = useRef(false);

  const projectNames = useMemo(() => {
    const names = new Map(projects.map((project) => [project.id, project.name]));
    if (!names.has(DEFAULT_PROJECT_ID)) names.set(DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME);
    if (selectedProject) names.set(selectedProject.id, selectedProject.name);
    return names;
  }, [projects, selectedProject]);

  const currentProjectName = projectNames.get(selectedProjectId) ?? "Current project";
  const data = page.scopeKey === scopeKey ? page : emptyPage(scopeKey, true);
  const selectedChats = useMemo(
    () => data.sessions.filter((chat) => selectedKeys.has(chat.sessionKey)),
    [data.sessions, selectedKeys],
  );
  const actionInProgress = busyProjectId !== null || busyKey !== null || selectionBusyAction !== null;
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
  }, [gateway, scopeKey, scopeProjectId]);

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

  const projectOrderById = useMemo(() => new Map(
    orderProjectsByPinned(projects, pinnedProjectIds, recentProjectUsage)
      .map((project, index) => [project.id, index]),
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
    selected: boolean,
  ) => {
    if (suppressSelectionClickRef.current === sessionKey) {
      suppressSelectionClickRef.current = null;
      return;
    }
    const anchorKey = selectionAnchorRef.current;
    if (event.shiftKey && anchorKey) {
      const anchorIndex = selectionOrder.indexOf(anchorKey);
      const targetIndex = selectionOrder.indexOf(sessionKey);
      if (anchorIndex >= 0 && targetIndex >= 0) {
        const start = Math.min(anchorIndex, targetIndex);
        const end = Math.max(anchorIndex, targetIndex);
        const range = selectionOrder.slice(start, end + 1);
        setSelectedKeys((previous) => {
          const next = event.ctrlKey || event.metaKey ? new Set(previous) : new Set<string>();
          for (const key of range) next.add(key);
          return next;
        });
        return;
      }
    }
    selectionAnchorRef.current = sessionKey;
    setChatSelected(sessionKey, !selected);
  }, [selectionOrder, setChatSelected]);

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
    const chat = purgeTarget;
    setPurgeTarget(null);
    actionInProgressRef.current = true;
    setBusyKey(chat.sessionKey);
    try {
      await permanentlyDeleteChat(gateway, chat);
      toast.success("Chat permanently deleted");
    } catch (purgeError) {
      showPersistentTrashError(errorMessage(purgeError, "The chat could not be permanently deleted."));
    } finally {
      await loadFirstPage(false);
      setBusyKey(null);
    }
  }, [gateway, loadFirstPage, purgeTarget]);

  const applyTrashAction = useCallback(async (
    action: "restore" | "purge",
    chats: TrashedChat[],
  ): Promise<TrashActionResult> => {
    let affected = 0;
    let completed = 0;
    const failures: TrashOperationFailure[] = [];
    const roots = trashSubtreeRoots(chats);
    const showProgress = roots.length > 2;
    actionCancelRequestedRef.current = false;
    if (showProgress) {
      setActionProgress({
        action,
        completed: 0,
        total: roots.length,
        currentTitle: roots[0]?.title?.trim() || roots[0]?.sessionKey || "Untitled chat",
        cancelRequested: false,
      });
    }
    for (let index = 0; index < roots.length; index += 1) {
      if (showProgress && actionCancelRequestedRef.current) break;
      const chat = roots[index]!;
      if (showProgress && index > 0) {
        setActionProgress((previous) => previous
          ? {
              ...previous,
              currentTitle: chat.title?.trim() || chat.sessionKey,
            }
          : previous);
      }
      try {
        affected += action === "restore"
          ? await restoreChatFromTrash(gateway, chat)
          : await permanentlyDeleteChat(gateway, chat);
      } catch (error) {
        failures.push({
          title: chat.title?.trim() || chat.sessionKey,
          message: errorMessage(
            error,
            action === "restore" ? "The chat could not be restored." : "The chat could not be permanently deleted.",
          ),
        });
      } finally {
        completed = index + 1;
        if (showProgress) {
          setActionProgress((previous) => previous
            ? { ...previous, completed }
            : previous);
        }
      }
    }
    return {
      affected,
      failures,
      cancelled: showProgress && completed < roots.length,
      completed,
      total: roots.length,
    };
  }, [gateway]);

  const cancelTrashAction = useCallback(() => {
    actionCancelRequestedRef.current = true;
    setActionProgress((previous) => previous
      ? { ...previous, cancelRequested: true }
      : previous);
  }, []);

  const showActionResult = useCallback((
    action: "restore" | "purge",
    affected: number,
    failures: TrashOperationFailure[],
    cancelled = false,
    remaining = 0,
  ) => {
    const actionLabel = action === "restore" ? "restored" : "permanently deleted";
    const cancellationDetail = cancelled
      ? `${chatCountLabel(remaining)} left in Trash.`
      : undefined;
    if (failures.length > 0) {
      const failureLabel = failures.length === 1 ? "chat" : "chats";
      const failedAction = action === "restore" ? "restored" : "permanently deleted";
      const completed = [
        affected > 0 ? `${chatCountLabel(affected)} ${actionLabel} successfully.` : undefined,
        cancellationDetail,
      ].filter(Boolean).join(" ") || undefined;
      showPersistentTrashError(
        `${failures.length} ${failureLabel} could not be ${failedAction}`,
        describeTrashFailures(failures, completed),
      );
    } else if (cancelled) {
      toast.info(action === "restore" ? "Restore cancelled" : "Delete cancelled", {
        description: [
          affected > 0 ? `${chatCountLabel(affected)} ${actionLabel}.` : "No chats were changed.",
          cancellationDetail,
        ].filter(Boolean).join(" "),
      });
    } else {
      toast.success(`${chatCountLabel(affected)} ${actionLabel}`);
    }
  }, []);

  const runBulkAction = useCallback(async () => {
    if (!bulkTarget) return;
    const target = bulkTarget;
    setBulkTarget(null);
    actionInProgressRef.current = true;
    setBusyProjectId(target.projectId);
    setBusyProjectAction(target.action);
    try {
      const completeGroup = await listAllTrashedChats(gateway, { projectId: target.projectId });
      const result = await applyTrashAction(target.action, completeGroup.sessions);
      showActionResult(
        target.action,
        result.affected,
        result.failures,
        result.cancelled,
        result.total - result.completed,
      );
      await loadFirstPage(false);
    } catch (bulkError) {
      const fallback = target.action === "restore"
        ? "The project chats could not all be restored."
        : "The project chats could not all be permanently deleted.";
      showPersistentTrashError(errorMessage(bulkError, fallback));
      await loadFirstPage(false);
    } finally {
      setBusyProjectId(null);
      setBusyProjectAction(null);
      setActionProgress(null);
      actionCancelRequestedRef.current = false;
    }
  }, [applyTrashAction, bulkTarget, gateway, loadFirstPage, showActionResult]);

  const runSelectionAction = useCallback(async () => {
    if (!selectionTarget) return;
    const target = selectionTarget;
    setSelectionTarget(null);
    actionInProgressRef.current = true;
    setSelectionBusyAction(target.action);
    try {
      const result = await applyTrashAction(target.action, target.chats);
      showActionResult(
        target.action,
        result.affected,
        result.failures,
        result.cancelled,
        result.total - result.completed,
      );
      await loadFirstPage(false);
    } catch (selectionError) {
      const fallback = target.action === "restore"
        ? "The selected chats could not all be restored."
        : "The selected chats could not all be permanently deleted.";
      showPersistentTrashError(errorMessage(selectionError, fallback));
      await loadFirstPage(false);
    } finally {
      setSelectionBusyAction(null);
      setActionProgress(null);
      actionCancelRequestedRef.current = false;
    }
  }, [applyTrashAction, loadFirstPage, selectionTarget, showActionResult]);

  const stickyHeader = (
    <div className="border-b border-border/50 px-4 sm:px-6">
      <div className="flex min-h-12 w-full flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2">
        <div className="min-w-0 text-xs text-muted-foreground" aria-live="polite">
          <span className="mr-2 font-semibold text-destructive">Trash</span>
          <span className="font-medium text-foreground">
            {showAllProjects ? "All projects" : currentProjectName}
          </span>
          {!data.loading ? <span className="ml-2 tabular-nums">{chatCountLabel(data.total)}</span> : null}
        </div>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
          {selectedChats.length > 0 ? (
            <>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-11 px-2.5 text-xs sm:h-8"
                disabled={actionInProgress}
                onClick={() => setSelectionTarget({ action: "restore", chats: selectedChats })}
              >
                {selectionBusyAction === "restore"
                  ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  : <RotateCcw className="h-3.5 w-3.5" />}
                Restore selection ({selectedChats.length})
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-11 px-2.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive sm:h-8"
                disabled={actionInProgress}
                onClick={() => setSelectionTarget({ action: "purge", chats: selectedChats })}
              >
                {selectionBusyAction === "purge"
                  ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  : <Trash2 className="h-3.5 w-3.5" />}
                Delete selection ({selectedChats.length})
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-11 px-2.5 text-xs sm:h-8"
                disabled={actionInProgress}
                onClick={clearSelection}
              >
                Clear selection
              </Button>
            </>
          ) : null}
          <label
            htmlFor="trash-all-projects"
            className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md px-2 text-xs font-medium text-foreground hover:bg-accent sm:min-h-8"
          >
            <Checkbox
              id="trash-all-projects"
              checked={showAllProjects}
              disabled={actionInProgress}
              onCheckedChange={(checked) => setShowAllProjects(checked === true)}
            />
            All projects
          </label>
        </div>
      </div>
    </div>
  );

  return (
    <PageShell
      maxWidth="full"
      padding="p-0"
      stickyHeader={stickyHeader}
      fullBleedHeader
      scrollRef={scrollRef}
    >
      <div className="mx-auto w-full max-w-6xl px-4 py-4 sm:px-6 sm:py-6" aria-busy={data.loading || data.loadingMore}>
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
              {showAllProjects ? "Trash is empty" : "No deleted chats in this project"}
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
              const projectBusy = busyProjectId === projectId;
              return (
                <section key={projectId} aria-labelledby={`trash-project-${projectId}`}>
                  <div className="mb-1 flex min-h-9 flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-baseline gap-2">
                      <h2 id={`trash-project-${projectId}`} className="truncate text-sm font-semibold text-foreground">
                        {projectName}
                      </h2>
                      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                        {projectCount.toLocaleString()}
                      </span>
                    </div>
                    {selectedChats.length === 0 ? <div className="flex items-center gap-1">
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
                            clickSelection(event, chat.sessionKey, selected);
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
                            onClick={(event) => clickSelection(event, chat.sessionKey, selected)}
                          >
                            <span className={`flex h-4 w-4 items-center justify-center rounded-[4px] border transition-colors ${
                              selected
                                ? "border-primary bg-primary text-primary-foreground"
                                : "border-input bg-background"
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
                                onClick={() => setPurgeTarget(chat)}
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
              This permanently deletes “{purgeTarget?.title?.trim() || "Untitled chat"}”, every linked child chat, their session records and transcript files. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => void purge()}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Delete permanently
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog
        open={actionProgress !== null}
        onOpenChange={(open) => { if (!open) cancelTrashAction(); }}
      >
        <DialogContent
          className="max-w-sm gap-4 [&>button.absolute]:hidden"
          onPointerDownOutside={(event) => event.preventDefault()}
        >
          <DialogHeader>
            <DialogTitle>
              {actionProgress?.action === "purge" ? "Deleting chats" : "Restoring chats"}
            </DialogTitle>
            <DialogDescription>
              {actionProgress?.cancelRequested
                ? `Finishing “${actionProgress.currentTitle}”. Remaining chats will stay in Trash.`
                : `${actionProgress?.completed ?? 0} of ${actionProgress?.total ?? 0} complete. Currently processing “${actionProgress?.currentTitle ?? "Untitled chat"}”.`}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Progress
              value={actionProgress
                ? (actionProgress.completed / actionProgress.total) * 100
                : 0}
              className={`h-2 [&>div]:duration-200 [&>div]:ease-out [&>div]:transition-transform motion-reduce:[&>div]:transition-none ${
                actionProgress?.action === "purge" ? "[&>div]:bg-destructive" : ""
              }`}
              aria-label={actionProgress?.action === "purge" ? "Deleting chats" : "Restoring chats"}
              aria-valuetext={`${actionProgress?.completed ?? 0} of ${actionProgress?.total ?? 0} items`}
            />
            <div className="flex justify-between text-xs tabular-nums text-muted-foreground">
              <span>{actionProgress?.cancelRequested ? "Cancelling after this chat" : "In progress"}</span>
              <span>{actionProgress?.completed ?? 0}/{actionProgress?.total ?? 0}</span>
            </div>
          </div>
          <DialogFooter>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8 px-3 text-xs"
              disabled={actionProgress?.cancelRequested}
              onClick={cancelTrashAction}
            >
              {actionProgress?.cancelRequested ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
                  Cancelling…
                </>
              ) : "Cancel"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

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
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => void runBulkAction()}
              className={bulkTarget?.action === "purge"
                ? "bg-destructive text-destructive-foreground hover:bg-destructive/90"
                : undefined}
            >
              {bulkTarget?.action === "purge" ? "Delete all permanently" : "Restore all"}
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
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => void runSelectionAction()}
              className={selectionTarget?.action === "purge"
                ? "bg-destructive text-destructive-foreground hover:bg-destructive/90"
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
