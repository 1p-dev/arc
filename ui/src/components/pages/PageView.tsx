import { useCallback, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { LayoutDashboard, MoreHorizontal, Plus } from "lucide-react";
import { toast } from "sonner";
import { AppInProject, AppView } from "@/components/apps/AppView";
import { openFromAppWindow } from "@/components/apps/app-open-actions";
import { useAppOpenInThisWindow } from "@/components/apps/useAppOpenInThisWindow";
import { appOwnProject, useAppProject } from "@/components/apps/useAppProject";
import { ARC_LIVE_APP_NAME, useArcTarget, type ArcTargetState } from "@/components/apps/useArcTarget";
import { DashboardHome } from "@/components/dashboard/DashboardHome";
import { KanbanBoardHome } from "@/components/dashboard/board/KanbanBoardHome";
import EmptyState from "@/components/EmptyState";
import { QuietScroller } from "@/components/QuietScroller";
import { useCornerPageSlot } from "@/components/shell/corner-page-slot";
import { Button } from "@/components/ui/button";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import type { AppAddress } from "@/lib/app-routes";
import type { WorkspaceOpenTarget } from "@/lib/workspace-link";
import { cn } from "@/lib/utils";
import { WholeSiteConfirmAlertDialog } from "./PageConfirmDialogs";
import {
  buildPageAppQuery,
  pageItemSlotKey,
  type AppPage,
  type ArcPageId,
  type PageItem,
  type PageItemScope,
} from "./page-types";
import {
  confirmAppSiteWide,
  readSiteWideConfirmReason,
  type SiteWideConfirmReason,
} from "./site-wide-confirm";

const backdropStyle: CSSProperties = {
  scrollbarGutter: "stable",
};

export type PageAppRenderProps = {
  slotKey: string;
  pageId: string;
  itemId: string;
  itemTitle: string;
  appRef: AppAddress;
  scope: PageItemScope;
  /** The declared view the frame opened with (when `what.view` is present). */
  initialView: string | null;
  /** Route `?tab=` value for a whole-app slot when `what.view` is absent (passed without `single=1`). */
  initialTab?: string | null;
  /** The declared view currently active for this shared frame. */
  activeView: string | null;
  /** Callback when the app reports a non-negative integer count for one of its declared views. */
  onCount: (view: string, n: number) => void;
  /** Callback when the app reports what view/query it shows now (`{ t: "view", query }`). */
  onView?: (query: string) => void;
  /** Optional Remove callback when the app is no longer installed. */
  onRemoveMissing?: () => void;
  /** Optional callback to revert an unconfirmed whole-site tab back to This project. */
  onKeepToProject?: () => void;
};

export type PageSurface = "page" | "panel" | "window";

export interface PageViewProps {
  /** The page definition (0, 1, or 2+ items). */
  page: AppPage;
  /** Active item id from the route, or null/undefined for the first item. */
  activeItemId?: string | null;
  /** Optional `?tab=` value from the route query, forwarded to a whole-app item (no declared `what.view`). */
  initialTab?: string | null;
  /** Called when the operator chooses another tab. */
  onSelectItem: (itemId: string) => void;
  /** Opens the Add-a-tab picker (+ button in the tab strip and in the empty state). */
  onAddTab?: () => void;
  /** Opens the Edit page sheet/drawer (⋯ button in the tab strip, or in the corner slot on 0/1-item pages). */
  onEditPage?: () => void;
  /** Removes a missing-app tab directly from its error notice. */
  onRemoveItem?: (itemId: string) => void;
  /** Reverts a whole-site tab to `scope: "project"` when the operator chooses "Keep to this project" on a mint refusal. */
  onKeepItemToProject?: (itemId: string) => void;
  /**
   * Slot keys to mount immediately (hidden when inactive) on first load.
   * Dashboard passes its shared Live arc slot so the Tasks count appears before any Live arc tab is visited.
   */
  eagerSlotKeys?: readonly string[];
  /**
   * Dashboard keeps the full status corner in the top band (md:pt-14), so the tab row sits under it.
   * Other pages place the tab row in the top band (`data-first-header-row`).
   */
  underCorner?: boolean;
  /**
   * Where this page view is hosted: a main-shell `"page"` (default), a chat `"panel"` tab, or its own `"window"`.
   * Panel and window hosts have no floating shell corner, so they omit shell corner clearance and route app opens
   * appropriately (`onWorkspaceOpen` in a panel, `openFromAppWindow` in a window).
   */
  surface?: PageSurface;
  /** Opens a workspace link from an app inside a chat panel tab beside the chat. */
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void;
  /** Pre-resolved `arc.target` state so Dashboard does not query it twice for Live arc. */
  arcTarget?: ArcTargetState;
  /** Called whenever a hosted app reports `{ t: "count", view, n }` (including non-tab signals like `"arc"`). */
  onAppCount?: (appRef: AppAddress, view: string, n: number) => void;
  /** Optional renderer override for app slots (for tests or specialized hosts). */
  renderApp?: (props: PageAppRenderProps) => ReactNode;
  /** Optional renderer override for Arc main-app pages (defaults to `DashboardHome`). */
  renderArcPage?: (pageId: ArcPageId) => ReactNode;
}

function PageAppBody({
  name,
  appProjectId,
  pageId,
  itemId,
  itemTitle,
  siteWide = false,
  initialQuery,
  activeView,
  chat,
  pretend = false,
  allowAllProjects = false,
  surface = "page",
  onWorkspaceOpen,
  onCount,
  onView,
  onRemoveMissing,
  onKeepToProject,
}: {
  name: string;
  appProjectId?: string | null;
  pageId: string;
  itemId: string;
  itemTitle: string;
  siteWide?: boolean;
  initialQuery: string;
  activeView: string | null;
  chat?: string | null;
  pretend?: boolean;
  allowAllProjects?: boolean;
  surface?: PageSurface;
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void;
  onCount: (view: string, n: number) => void;
  onView?: (query: string) => void;
  onRemoveMissing?: () => void;
  onKeepToProject?: () => void;
}) {
  const openApp = useAppOpenInThisWindow();
  const gateway = useGateway();
  const { projects, scopeProjectId, lastProjectId } = useProject();
  const chatProject = useAppProject(appProjectId === undefined ? (chat ?? null) : null);
  const project = appProjectId === undefined ? chatProject : appOwnProject(appProjectId);

  const [fallbackConfirm, setFallbackConfirm] = useState<{
    reason: SiteWideConfirmReason;
    reopen: () => void;
  } | null>(null);
  const [confirmingFallback, setConfirmingFallback] = useState(false);

  const appRef: AppAddress = appProjectId
    ? { source: "project", projectId: appProjectId, name }
    : { source: "arc", name };
  const effectiveProjectId = appProjectId || scopeProjectId || lastProjectId || "";
  const projectName =
    (Array.isArray(projects)
      ? projects.find((entry) => entry.id === effectiveProjectId)?.name
      : undefined) || "Harness Testing";

  const handleConfirmFallback = async () => {
    if (!fallbackConfirm || confirmingFallback) return;
    const current = fallbackConfirm;
    setConfirmingFallback(true);
    try {
      await confirmAppSiteWide(gateway, appRef);
      setFallbackConfirm(null);
      current.reopen();
    } catch (error) {
      toast.error(
        error instanceof Error && error.message
          ? error.message
          : "Could not confirm whole-site access.",
      );
    } finally {
      setConfirmingFallback(false);
    }
  };

  return (
    <div className="h-full w-full" data-page-app-frame={name}>
      <AppInProject project={project}>
        {(projectId) => (
          <AppView
            name={name}
            place="page"
            projectId={projectId}
            appProjectId={appProjectId ?? null}
            pageId={pageId}
            itemId={itemId}
            siteWide={siteWide}
            chat={chat ?? null}
            pretend={pretend}
            allowAllProjects={allowAllProjects}
            initialQuery={initialQuery}
            activeView={activeView}
            hideChrome
            onRemoveMissing={onRemoveMissing}
            onSiteWideNotConfirmed={({ reason, reopen }) => {
              setFallbackConfirm({ reason: readSiteWideConfirmReason(reason), reopen });
            }}
            onCount={onCount}
            onView={onView}
            onOpen={(ask, info) =>
              surface === "window"
                ? openFromAppWindow(ask)
                : openApp(ask, {
                    onWorkspaceOpen,
                    context: info?.context,
                    verifiedAgentId: info?.verifiedAgentId,
                    projectId,
                  })
            }
          />
        )}
      </AppInProject>
      {fallbackConfirm ? (
        <WholeSiteConfirmAlertDialog
          open
          reason={fallbackConfirm.reason}
          appTitle={itemTitle || name}
          projectName={projectName}
          busy={confirmingFallback}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setFallbackConfirm(null);
          }}
          onKeep={() => {
            setFallbackConfirm(null);
            onKeepToProject?.();
          }}
          onConfirm={handleConfirmFallback}
        />
      ) : null}
    </div>
  );
}

function BareLiveArcSlot({
  pageId,
  itemId,
  itemTitle,
  siteWide,
  initialView,
  initialTab = null,
  activeView,
  surface,
  onWorkspaceOpen,
  onCount,
  onView,
  onRemoveMissing,
  onKeepToProject,
  target,
}: {
  pageId: string;
  itemId: string;
  itemTitle: string;
  siteWide: boolean;
  initialView: string | null;
  initialTab?: string | null;
  activeView: string | null;
  surface: PageSurface;
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void;
  onCount: (view: string, n: number) => void;
  onView?: (query: string) => void;
  onRemoveMissing?: () => void;
  onKeepToProject?: () => void;
  target: ArcTargetState;
}) {
  const { allProjects } = useProject();
  if (!target.settled) return null;
  if (target.notSetUp) {
    return (
      <p className="p-6 text-sm text-muted-foreground" role="status">
        Live arc's settings could not be read (see the gateway log), so it will not pick an arc by itself. To see the real
        arc, open Live arc from one of its chats.
      </p>
    );
  }
  if (target.failed) {
    return (
      <p className="p-6 text-sm text-muted-foreground" role="status">
        Live arc could not tell which arc to open here. Open it again, or open it from a chat.
      </p>
    );
  }
  const inAllProjects = allProjects === true;
  if (target.pretend && !inAllProjects && !siteWide) {
    return (
      <PageAppBody
        key="pretend"
        name={ARC_LIVE_APP_NAME}
        pageId={pageId}
        itemId={itemId}
        itemTitle={itemTitle}
        initialQuery={buildPageAppQuery(initialView, target.chat, initialTab)}
        activeView={activeView}
        chat={target.chat}
        pretend
        surface={surface}
        onWorkspaceOpen={onWorkspaceOpen}
        onCount={onCount}
        onView={onView}
        onRemoveMissing={onRemoveMissing}
        onKeepToProject={onKeepToProject}
      />
    );
  }
  const chat = target.pretend ? null : target.chat;
  const openChat = inAllProjects || siteWide ? chat : null;
  return (
    <PageAppBody
      key={siteWide ? "site-wide" : "real"}
      name={ARC_LIVE_APP_NAME}
      pageId={pageId}
      itemId={itemId}
      itemTitle={itemTitle}
      siteWide={siteWide}
      initialQuery={buildPageAppQuery(initialView, openChat, initialTab)}
      activeView={activeView}
      chat={openChat}
      allowAllProjects
      surface={surface}
      onWorkspaceOpen={onWorkspaceOpen}
      onCount={onCount}
      onView={onView}
      onRemoveMissing={onRemoveMissing}
      onKeepToProject={onKeepToProject}
    />
  );
}

function OwnArcTargetLiveArcSlot({
  pageId,
  itemId,
  itemTitle,
  siteWide,
  initialView,
  initialTab = null,
  activeView,
  surface,
  onWorkspaceOpen,
  onCount,
  onView,
  onRemoveMissing,
  onKeepToProject,
}: {
  pageId: string;
  itemId: string;
  itemTitle: string;
  siteWide: boolean;
  initialView: string | null;
  initialTab?: string | null;
  activeView: string | null;
  surface: PageSurface;
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void;
  onCount: (view: string, n: number) => void;
  onView?: (query: string) => void;
  onRemoveMissing?: () => void;
  onKeepToProject?: () => void;
}) {
  const target = useArcTarget();
  return (
    <BareLiveArcSlot
      pageId={pageId}
      itemId={itemId}
      itemTitle={itemTitle}
      siteWide={siteWide}
      initialView={initialView}
      initialTab={initialTab}
      activeView={activeView}
      surface={surface}
      onWorkspaceOpen={onWorkspaceOpen}
      onCount={onCount}
      onView={onView}
      onRemoveMissing={onRemoveMissing}
      onKeepToProject={onKeepToProject}
      target={target}
    />
  );
}

function DefaultPageApp({
  pageId,
  itemId,
  itemTitle,
  appRef,
  scope,
  initialView,
  initialTab = null,
  activeView,
  onCount,
  onView,
  onRemoveMissing,
  onKeepToProject,
  arcTarget,
  surface,
  onWorkspaceOpen,
}: PageAppRenderProps & {
  arcTarget?: ArcTargetState;
  surface: PageSurface;
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void;
}) {
  const siteWide = scope === "site";
  if (appRef.source === "arc" && appRef.name === ARC_LIVE_APP_NAME) {
    return arcTarget ? (
      <BareLiveArcSlot
        pageId={pageId}
        itemId={itemId}
        itemTitle={itemTitle}
        siteWide={siteWide}
        initialView={initialView}
        initialTab={initialTab}
        activeView={activeView}
        surface={surface}
        onWorkspaceOpen={onWorkspaceOpen}
        onCount={onCount}
        onView={onView}
        onRemoveMissing={onRemoveMissing}
        onKeepToProject={onKeepToProject}
        target={arcTarget}
      />
    ) : (
      <OwnArcTargetLiveArcSlot
        pageId={pageId}
        itemId={itemId}
        itemTitle={itemTitle}
        siteWide={siteWide}
        initialView={initialView}
        initialTab={initialTab}
        activeView={activeView}
        surface={surface}
        onWorkspaceOpen={onWorkspaceOpen}
        onCount={onCount}
        onView={onView}
        onRemoveMissing={onRemoveMissing}
        onKeepToProject={onKeepToProject}
      />
    );
  }
  const appProjectId = appRef.source === "project" ? appRef.projectId : undefined;
  return (
    <PageAppBody
      name={appRef.name}
      appProjectId={appProjectId}
      pageId={pageId}
      itemId={itemId}
      itemTitle={itemTitle}
      siteWide={siteWide}
      initialQuery={buildPageAppQuery(initialView, null, initialTab)}
      activeView={activeView}
      surface={surface}
      onWorkspaceOpen={onWorkspaceOpen}
      onCount={onCount}
      onView={onView}
      onRemoveMissing={onRemoveMissing}
      onKeepToProject={onKeepToProject}
    />
  );
}

type MountedSlotRecord = {
  initialView: string | null;
  initialTab: string | null;
  lastActiveView: string | null;
};

/**
 * Draws any configurable page from its list of items:
 * - 0 items: empty state ("No tabs yet").
 * - 1 item: the item alone with no tab row.
 * - 2+ items: full-bleed `ResponsiveTabHeader`, mounting each slot on first visit and keeping visited frames mounted in place.
 */
export function PageView({
  page,
  activeItemId,
  initialTab,
  onSelectItem,
  onAddTab,
  onEditPage,
  onRemoveItem,
  onKeepItemToProject,
  eagerSlotKeys,
  underCorner = false,
  surface = "page",
  onWorkspaceOpen,
  arcTarget,
  onAppCount,
  renderApp,
  renderArcPage,
}: PageViewProps) {
  const cornerSlot = useCornerPageSlot();
  const { items } = page;
  const currentItem = items.length > 0
    ? (items.find((item) => item.id === activeItemId) ?? items[0])
    : null;
  const currentSlotKey = currentItem ? pageItemSlotKey(currentItem) : null;
  const normalizedRouteTab = initialTab?.trim() || null;
  const currentView = currentItem && currentItem.what.kind === "app" ? (currentItem.what.view ?? null) : null;
  const currentRouteTab =
    currentItem && currentItem.what.kind === "app" && currentView === null ? normalizedRouteTab : null;
  const currentActiveView = currentView ?? currentRouteTab;

  // Deduplicate slots in item order so shared app views mount a single frame in one stable tree position.
  const uniqueSlots: Array<{ slotKey: string; item: PageItem }> = [];
  const seenSlots = new Set<string>();
  for (const item of items) {
    const slotKey = pageItemSlotKey(item);
    if (seenSlots.has(slotKey)) continue;
    seenSlots.add(slotKey);
    uniqueSlots.push({ slotKey, item });
  }

  // Derived at render time so a newly selected or eager-mounted slot mounts in the same commit with no stale paint frame.
  const [mountedSlots, setMountedSlots] = useState<Record<string, MountedSlotRecord>>(() => {
    const initial: Record<string, MountedSlotRecord> = {};
    if (currentSlotKey) {
      initial[currentSlotKey] = {
        initialView: currentView,
        initialTab: currentRouteTab,
        lastActiveView: currentActiveView,
      };
    }
    if (eagerSlotKeys?.length) {
      const eagerSet = new Set(eagerSlotKeys);
      for (const { slotKey, item } of uniqueSlots) {
        if (eagerSet.has(slotKey) && !initial[slotKey]) {
          const view = item.what.kind === "app" ? (item.what.view ?? null) : null;
          initial[slotKey] = { initialView: view, initialTab: null, lastActiveView: view };
        }
      }
    }
    return initial;
  });

  // Check whether any active or eager slot needs to be added/updated in mountedSlots during render.
  let nextMounted: Record<string, MountedSlotRecord> | null = null;
  if (currentSlotKey) {
    const existing = mountedSlots[currentSlotKey];
    if (!existing) {
      nextMounted = {
        ...mountedSlots,
        [currentSlotKey]: {
          initialView: currentView,
          initialTab: currentRouteTab,
          lastActiveView: currentActiveView,
        },
      };
    } else if (currentView !== null) {
      if (existing.lastActiveView !== currentView) {
        nextMounted = {
          ...mountedSlots,
          [currentSlotKey]: { ...existing, lastActiveView: currentView },
        };
      }
    } else if (existing.lastActiveView !== currentRouteTab) {
      nextMounted = {
        ...mountedSlots,
        [currentSlotKey]: { ...existing, lastActiveView: currentRouteTab },
      };
    }
  }
  if (eagerSlotKeys?.length) {
    const eagerSet = new Set(eagerSlotKeys);
    for (const { slotKey, item } of uniqueSlots) {
      const target = nextMounted ?? mountedSlots;
      if (eagerSet.has(slotKey) && !target[slotKey]) {
        const view = item.what.kind === "app" ? (item.what.view ?? null) : null;
        nextMounted = {
          ...target,
          [slotKey]: { initialView: view, initialTab: null, lastActiveView: view },
        };
      }
    }
  }
  if (nextMounted) {
    setMountedSlots(nextMounted);
  }
  const activeMountedSlots = nextMounted ?? mountedSlots;

  // Counts reported by app frames via `{ t: "count", view, n }`, keyed by `${slotKey}:${view}`.
  const [counts, setCounts] = useState<Record<string, number>>({});
  const handleCount = useCallback(
    (slotKey: string, appRef: AppAddress, view: string, n: number) => {
      const key = `${slotKey}:${view}`;
      setCounts((prev) => (prev[key] === n ? prev : { ...prev, [key]: n }));
      onAppCount?.(appRef, view, n);
    },
    [onAppCount],
  );

  // Sync the host tab bar when an active shared frame (e.g. Live arc in single=1 Dashboard mode) navigates internally
  // between its own declared views (opening a filed task or decision from Activity). Track the last view reported per
  // slot so stale echoes after a host tab switch, or reports from hidden slots, never bounce the operator back.
  const lastReportedViewRef = useRef<Record<string, string | null>>({});
  const latestViewContextRef = useRef({ currentSlotKey, currentView, items, onSelectItem, activeMountedSlots });
  latestViewContextRef.current = { currentSlotKey, currentView, items, onSelectItem, activeMountedSlots };
  const handleAppView = useCallback((slotKey: string, query: string) => {
    const params = new URLSearchParams(query.startsWith("?") ? query.slice(1) : query);
    const tab = params.get("tab")?.trim() ?? "";
    if (!tab) return;
    const {
      currentSlotKey: activeSlot,
      currentView: activeTabView,
      items: pageItems,
      onSelectItem: selectItem,
      activeMountedSlots: mounted,
    } = latestViewContextRef.current;
    const prev = lastReportedViewRef.current[slotKey] ?? mounted[slotKey]?.initialView ?? null;
    lastReportedViewRef.current[slotKey] = tab;
    if (slotKey !== activeSlot || tab === prev || tab === activeTabView) return;
    const match = pageItems.find(
      (entry) => pageItemSlotKey(entry) === slotKey && entry.what.kind === "app" && entry.what.view === tab,
    );
    if (match) selectItem(match.id);
  }, []);

  const hasShellCorner = surface === "page";

  const cornerMenuPortal =
    hasShellCorner && onEditPage && cornerSlot
      ? createPortal(
          <button
            type="button"
            className="shell-float group flex w-8 items-center justify-center text-foreground transition-all hover:bg-accent"
            aria-label={`${page.title}: page menu`}
            title="Edit page"
            onClick={onEditPage}
          >
            <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
          </button>,
          cornerSlot,
        )
      : null;

  if (items.length === 0) {
    return (
      <div data-page-view={page.id} className="flex h-full min-h-0 flex-col bg-background">
        {cornerMenuPortal}
        <div className="page-backdrop flex flex-1 items-center justify-center">
          <EmptyState
            size="lg"
            icon={LayoutDashboard}
            title="No tabs yet"
            description={`Add a tab to ${page.title}: one of Arc's pages, a view of Live arc, or an app from Arc or a project.`}
            action={
              onAddTab ? (
                <Button type="button" onClick={onAddTab}>
                  <Plus className="mr-1.5 h-4 w-4" aria-hidden />
                  Add a tab
                </Button>
              ) : undefined
            }
          />
        </div>
      </div>
    );
  }

  const hasTabRow = items.length >= 2;

  const persistentActions =
    onAddTab || onEditPage ? (
      <div className="flex items-center gap-0.5">
        {onAddTab ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            aria-label="Add a tab"
            title="Add a tab"
            onClick={onAddTab}
          >
            <Plus className="h-4 w-4" aria-hidden />
          </Button>
        ) : null}
        {onEditPage ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            aria-label="Edit page"
            title="Edit page"
            onClick={onEditPage}
          >
            <MoreHorizontal className="h-4 w-4" aria-hidden />
          </Button>
        ) : null}
      </div>
    ) : undefined;

  const renderSlot = (slotKey: string, item: PageItem) => {
    const isActive = slotKey === currentSlotKey;
    const record = activeMountedSlots[slotKey];
    if (!record) return null;

    let content: ReactNode;
    if (item.what.kind === "arc") {
      content = renderArcPage ? (
        renderArcPage(item.what.page)
      ) : (
        <QuietScroller
          frameClassName="h-full"
          className="page-backdrop overflow-auto bg-background"
          style={backdropStyle}
        >
          <div className={cn(hasTabRow || !hasShellCorner ? "pt-6 pb-10" : "pt-10 pb-10 md:pt-14")}>
            {item.what.page === "board" ? <KanbanBoardHome isActive={isActive} scope={item.scope} /> : <DashboardHome />}
          </div>
        </QuietScroller>
      );
    } else {
      const appRef = item.what.ref;
      const removableItem = isActive && currentItem ? currentItem : item;
      const appProps: PageAppRenderProps = {
        slotKey,
        pageId: page.id,
        itemId: item.id,
        itemTitle: item.title,
        appRef,
        scope: item.scope,
        initialView: record.initialView,
        initialTab: record.initialTab,
        activeView: record.lastActiveView,
        onCount: (view, n) => handleCount(slotKey, appRef, view, n),
        onView: (query) => handleAppView(slotKey, query),
        onRemoveMissing: onRemoveItem ? () => onRemoveItem(removableItem.id) : undefined,
        onKeepToProject: onKeepItemToProject ? () => onKeepItemToProject(item.id) : undefined,
      };
      const inner = renderApp ? (
        renderApp(appProps)
      ) : (
        <DefaultPageApp
          {...appProps}
          arcTarget={arcTarget}
          surface={surface}
          onWorkspaceOpen={onWorkspaceOpen}
        />
      );
      content = hasTabRow || !hasShellCorner ? inner : <div className="h-full w-full md:pt-14">{inner}</div>;
    }

    return (
      <div
        key={slotKey}
        data-page-slot={slotKey}
        aria-hidden={!isActive || undefined}
        className={cn("h-full w-full", !isActive && "hidden")}
      >
        {content}
      </div>
    );
  };

  return (
    <div data-page-view={page.id} className="flex h-full min-h-0 flex-col bg-background">
      {hasTabRow ? (
        <div
          data-first-header-row={hasShellCorner && !underCorner ? "" : undefined}
          className={cn("shrink-0", hasShellCorner && underCorner ? "md:pt-14" : "bg-background")}
        >
          <ResponsiveTabHeader
            persistentActions={persistentActions}
            overflowLabel="More tabs"
            className={surface === "panel" ? "pl-2 pr-2" : undefined}
          >
            {items.map((item) => {
              const slotKey = pageItemSlotKey(item);
              const rawCount = item.what.kind === "app" && item.what.view
                ? counts[`${slotKey}:${item.what.view}`]
                : undefined;
              const tabCount = rawCount !== undefined && rawCount > 0 ? rawCount : undefined;
              return (
                <ResponsiveTab
                  key={item.id}
                  active={currentItem !== null && item.id === currentItem.id}
                  count={tabCount}
                  onClick={() => onSelectItem(item.id)}
                >
                  {item.title}
                </ResponsiveTab>
              );
            })}
          </ResponsiveTabHeader>
        </div>
      ) : (
        cornerMenuPortal
      )}
      <div className="relative min-h-0 flex-1">
        {uniqueSlots.map(({ slotKey, item }) => renderSlot(slotKey, item))}
      </div>
    </div>
  );
}
