import { useCallback, useState, type CSSProperties, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { LayoutDashboard } from "lucide-react";
import { AppInProject, AppView } from "@/components/apps/AppView";
import { openFromAppWindow, openInThisWindow } from "@/components/apps/app-open-actions";
import { appOwnProject, useAppProject } from "@/components/apps/useAppProject";
import { ARC_LIVE_APP_NAME, useArcTarget, type ArcTargetState } from "@/components/apps/useArcTarget";
import { DashboardHome } from "@/components/dashboard/DashboardHome";
import EmptyState from "@/components/EmptyState";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { useProject } from "@/contexts/ProjectContext";
import { useIsMobile } from "@/hooks/use-mobile";
import type { AppAddress } from "@/lib/app-routes";
import type { WorkspaceOpenTarget } from "@/lib/workspace-link";
import { cn } from "@/lib/utils";
import {
  pageItemSlotKey,
  type AppPage,
  type ArcPageId,
  type PageItem,
  type PageItemScope,
} from "./page-types";

const backdropStyle: CSSProperties = {
  scrollbarGutter: "stable",
};

export type PageAppRenderProps = {
  slotKey: string;
  appRef: AppAddress;
  scope: PageItemScope;
  /** The declared view the frame opened with (when `what.view` is present). */
  initialView: string | null;
  /** The declared view currently active for this shared frame. */
  activeView: string | null;
  /** Callback when the app reports a non-negative integer count for one of its declared views. */
  onCount: (view: string, n: number) => void;
};

export type PageSurface = "page" | "panel" | "window";

export interface PageViewProps {
  /** The page definition (0, 1, or 2+ items). */
  page: AppPage;
  /** Active item id from the route, or null/undefined for the first item. */
  activeItemId?: string | null;
  /** Called when the operator chooses another tab. */
  onSelectItem: (itemId: string) => void;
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

/** Builds the initial query string for an app frame opened on a single declared view (with optional chat). */
function buildAppQuery(view: string | null, chat: string | null): string {
  const params = new URLSearchParams();
  if (chat) params.set("chat", chat);
  if (view) {
    params.set("tab", view);
    params.set("single", "1");
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : "";
}

function PageAppBody({
  name,
  appProjectId,
  initialQuery,
  activeView,
  chat,
  pretend = false,
  allowAllProjects = false,
  surface = "page",
  onWorkspaceOpen,
  onCount,
}: {
  name: string;
  appProjectId?: string | null;
  initialQuery: string;
  activeView: string | null;
  chat?: string | null;
  pretend?: boolean;
  allowAllProjects?: boolean;
  surface?: PageSurface;
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void;
  onCount: (view: string, n: number) => void;
}) {
  const navigate = useNavigate();
  const phone = useIsMobile();
  const chatProject = useAppProject(appProjectId === undefined ? (chat ?? null) : null);
  const project = appProjectId === undefined ? chatProject : appOwnProject(appProjectId);

  return (
    <div className="h-full w-full" data-page-app-frame={name}>
      <AppInProject project={project}>
        {(projectId) => (
          <AppView
            name={name}
            place="page"
            projectId={projectId}
            appProjectId={appProjectId ?? null}
            chat={chat ?? null}
            pretend={pretend}
            allowAllProjects={allowAllProjects}
            initialQuery={initialQuery}
            activeView={activeView}
            hideChrome
            onCount={onCount}
            onOpen={(ask) =>
              surface === "window"
                ? openFromAppWindow(ask)
                : openInThisWindow(ask, navigate, window, onWorkspaceOpen, { phone })
            }
          />
        )}
      </AppInProject>
    </div>
  );
}

function BareLiveArcSlot({
  initialView,
  activeView,
  surface,
  onWorkspaceOpen,
  onCount,
  target,
}: {
  initialView: string | null;
  activeView: string | null;
  surface: PageSurface;
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void;
  onCount: (view: string, n: number) => void;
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
  if (target.pretend && !inAllProjects) {
    return (
      <PageAppBody
        key="pretend"
        name={ARC_LIVE_APP_NAME}
        initialQuery={buildAppQuery(initialView, target.chat)}
        activeView={activeView}
        chat={target.chat}
        pretend
        surface={surface}
        onWorkspaceOpen={onWorkspaceOpen}
        onCount={onCount}
      />
    );
  }
  const chat = target.pretend ? null : target.chat;
  const openChat = inAllProjects ? chat : null;
  return (
    <PageAppBody
      key="real"
      name={ARC_LIVE_APP_NAME}
      initialQuery={buildAppQuery(initialView, openChat)}
      activeView={activeView}
      chat={openChat}
      allowAllProjects
      surface={surface}
      onWorkspaceOpen={onWorkspaceOpen}
      onCount={onCount}
    />
  );
}

function OwnArcTargetLiveArcSlot({
  initialView,
  activeView,
  surface,
  onWorkspaceOpen,
  onCount,
}: {
  initialView: string | null;
  activeView: string | null;
  surface: PageSurface;
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void;
  onCount: (view: string, n: number) => void;
}) {
  const target = useArcTarget();
  return (
    <BareLiveArcSlot
      initialView={initialView}
      activeView={activeView}
      surface={surface}
      onWorkspaceOpen={onWorkspaceOpen}
      onCount={onCount}
      target={target}
    />
  );
}

function DefaultPageApp({
  appRef,
  initialView,
  activeView,
  onCount,
  arcTarget,
  surface,
  onWorkspaceOpen,
}: PageAppRenderProps & {
  arcTarget?: ArcTargetState;
  surface: PageSurface;
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void;
}) {
  if (appRef.source === "arc" && appRef.name === ARC_LIVE_APP_NAME) {
    return arcTarget ? (
      <BareLiveArcSlot
        initialView={initialView}
        activeView={activeView}
        surface={surface}
        onWorkspaceOpen={onWorkspaceOpen}
        onCount={onCount}
        target={arcTarget}
      />
    ) : (
      <OwnArcTargetLiveArcSlot
        initialView={initialView}
        activeView={activeView}
        surface={surface}
        onWorkspaceOpen={onWorkspaceOpen}
        onCount={onCount}
      />
    );
  }
  const appProjectId = appRef.source === "project" ? appRef.projectId : undefined;
  return (
    <PageAppBody
      name={appRef.name}
      appProjectId={appProjectId}
      initialQuery={buildAppQuery(initialView, null)}
      activeView={activeView}
      surface={surface}
      onWorkspaceOpen={onWorkspaceOpen}
      onCount={onCount}
    />
  );
}

type MountedSlotRecord = {
  initialView: string | null;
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
  onSelectItem,
  underCorner = false,
  surface = "page",
  onWorkspaceOpen,
  arcTarget,
  onAppCount,
  renderApp,
  renderArcPage,
}: PageViewProps) {
  const { items } = page;
  const currentItem = items.length > 0
    ? (items.find((item) => item.id === activeItemId) ?? items[0])
    : null;
  const currentSlotKey = currentItem ? pageItemSlotKey(currentItem) : null;
  const currentView = currentItem && currentItem.what.kind === "app" ? (currentItem.what.view ?? null) : null;

  // Derived at render time so a newly selected tab mounts in the same commit with no stale paint frame.
  const [mountedSlots, setMountedSlots] = useState<Record<string, MountedSlotRecord>>(() => {
    if (!currentSlotKey) return {};
    return {
      [currentSlotKey]: { initialView: currentView, lastActiveView: currentView },
    };
  });
  if (currentSlotKey) {
    const existing = mountedSlots[currentSlotKey];
    if (!existing) {
      setMountedSlots((prev) => ({
        ...prev,
        [currentSlotKey]: { initialView: currentView, lastActiveView: currentView },
      }));
    } else if (currentView !== null && existing.lastActiveView !== currentView) {
      setMountedSlots((prev) => ({
        ...prev,
        [currentSlotKey]: { ...prev[currentSlotKey], lastActiveView: currentView },
      }));
    }
  }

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

  if (items.length === 0) {
    return (
      <div data-page-view={page.id} className="flex h-full min-h-0 flex-col bg-background">
        <div className="page-backdrop flex flex-1 items-center justify-center">
          <EmptyState
            size="lg"
            icon={LayoutDashboard}
            title="No tabs yet"
            description={`Add a tab to ${page.title}: one of Arc's pages, a view of Live arc, or an app from Arc or a project.`}
          />
        </div>
      </div>
    );
  }

  const hasTabRow = items.length >= 2;
  const hasShellCorner = surface === "page";

  // Deduplicate slots in item order so shared app views mount a single frame in one stable tree position.
  const uniqueSlots: Array<{ slotKey: string; item: PageItem }> = [];
  const seenSlots = new Set<string>();
  for (const item of items) {
    const slotKey = pageItemSlotKey(item);
    if (seenSlots.has(slotKey)) continue;
    seenSlots.add(slotKey);
    uniqueSlots.push({ slotKey, item });
  }

  const renderSlot = (slotKey: string, item: PageItem) => {
    const isActive = slotKey === currentSlotKey;
    const record = mountedSlots[slotKey];
    if (!record) return null;

    let content: ReactNode;
    if (item.what.kind === "arc") {
      content = renderArcPage ? (
        renderArcPage(item.what.page)
      ) : (
        <div
          className="page-backdrop h-full overflow-auto bg-background"
          style={backdropStyle}
        >
          <div className={cn(hasTabRow || !hasShellCorner ? "pt-6 pb-10" : "pt-10 pb-10 md:pt-14")}>
            <DashboardHome />
          </div>
        </div>
      );
    } else {
      const appRef = item.what.ref;
      const appProps: PageAppRenderProps = {
        slotKey,
        appRef,
        scope: item.scope,
        initialView: record.initialView,
        activeView: record.lastActiveView,
        onCount: (view, n) => handleCount(slotKey, appRef, view, n),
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
      ) : null}
      <div className="relative min-h-0 flex-1">
        {uniqueSlots.map(({ slotKey, item }) => renderSlot(slotKey, item))}
      </div>
    </div>
  );
}
