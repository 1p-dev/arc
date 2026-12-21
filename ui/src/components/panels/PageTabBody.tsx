import { useCallback, useState } from "react";
import { ExternalLink, MoreHorizontal } from "lucide-react";
import { PageView, type PageAppRenderProps } from "@/components/pages/PageView";
import { pageWindowHref } from "@/components/pages/apps-pages-api";
import { DEFAULT_DASHBOARD_PAGE_ID, type AppPage, type ArcPageId } from "@/components/pages/page-types";
import { useAppPage, useDashboardPageForArcPresence } from "@/components/pages/useAppPages";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { APP_WINDOW_FEATURES } from "@/lib/app-routes";
import type { WorkspaceOpenTarget } from "@/lib/workspace-link";
import { PANEL_BAND_BUTTON, PanelBandControls, usePanelControlsSlot } from "./panel-controls-slot";
import type { PanelTab } from "./types";
import type { PanelsApi } from "./usePanels";

/**
 * A configurable page tab's body beside a chat (`kind: "page"`): renders `PageView` in the panel's narrow width
 * (overflow under More, Dashboard as the real `DashboardHome`, app tabs as frames), remembers the active inner tab in
 * `tab.view.itemId`, offers "Open in a window" in the panel tab's band menu, and shows "This page is no longer here"
 * with Close when the page has been deleted.
 */
export function PageTabBody({
  tab,
  panels,
  onClose,
  onWorkspaceOpen,
  renderApp,
  renderArcPage,
}: {
  tab: PanelTab;
  panels: PanelsApi;
  onClose: () => void;
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void;
  renderApp?: (props: PageAppRenderProps) => React.ReactNode;
  renderArcPage?: (pageId: ArcPageId) => React.ReactNode;
}) {
  const pageId = tab.source.pageId ?? "";
  const lookup = useAppPage(pageId);
  const initialItemId = typeof tab.view?.itemId === "string" && tab.view.itemId ? tab.view.itemId : null;

  // Reset the selected inner tab in the same render commit if the tab's source pageId changes (`panels update`).
  const [trackedPageId, setTrackedPageId] = useState(pageId);
  const [activeItemId, setActiveItemId] = useState<string | null>(initialItemId);
  if (trackedPageId !== pageId) {
    setTrackedPageId(pageId);
    setActiveItemId(initialItemId);
  }

  const handleSelectItem = useCallback(
    (nextId: string) => {
      setActiveItemId(nextId);
      panels.saveView(tab.id, { itemId: nextId });
    },
    [panels, tab.id],
  );

  if (lookup.status === "loading") {
    return (
      <div role="status" className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
        Opening page…
      </div>
    );
  }

  if (lookup.status === "missing") {
    return (
      <div role="status" className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm">
        <p className="max-w-sm text-muted-foreground">This page is no longer here</p>
        <Button type="button" variant="outline" size="sm" onClick={onClose}>
          Close
        </Button>
      </div>
    );
  }

  if (lookup.status === "error") {
    return (
      <div role="alert" className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm">
        <p className="max-w-sm text-muted-foreground">{lookup.message}</p>
        <Button type="button" variant="outline" size="sm" onClick={onClose}>
          Close
        </Button>
      </div>
    );
  }

  const page = lookup.page;
  if (page.id === DEFAULT_DASHBOARD_PAGE_ID) {
    return (
      <DashboardPageTabBody
        key={page.id}
        page={page}
        activeItemId={activeItemId}
        onSelectItem={handleSelectItem}
        onWorkspaceOpen={onWorkspaceOpen}
        renderApp={renderApp}
        renderArcPage={renderArcPage}
      />
    );
  }

  return (
    <ReadyPageTabBody
      key={page.id}
      page={page}
      activeItemId={activeItemId}
      onSelectItem={handleSelectItem}
      onWorkspaceOpen={onWorkspaceOpen}
      renderApp={renderApp}
      renderArcPage={renderArcPage}
    />
  );
}

function DashboardPageTabBody({
  page,
  activeItemId,
  onSelectItem,
  onWorkspaceOpen,
  renderApp,
  renderArcPage,
}: {
  page: AppPage;
  activeItemId: string | null;
  onSelectItem: (itemId: string) => void;
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void;
  renderApp?: (props: PageAppRenderProps) => React.ReactNode;
  renderArcPage?: (pageId: ArcPageId) => React.ReactNode;
}) {
  const { page: filteredPage, arcTarget, onAppCount } = useDashboardPageForArcPresence(page, activeItemId);
  return (
    <ReadyPageTabBody
      page={filteredPage}
      activeItemId={activeItemId}
      onSelectItem={onSelectItem}
      onWorkspaceOpen={onWorkspaceOpen}
      arcTarget={arcTarget}
      onAppCount={onAppCount}
      renderApp={renderApp}
      renderArcPage={renderArcPage}
    />
  );
}

function ReadyPageTabBody({
  page,
  activeItemId,
  onSelectItem,
  onWorkspaceOpen,
  arcTarget,
  onAppCount,
  renderApp,
  renderArcPage,
}: {
  page: AppPage;
  activeItemId: string | null;
  onSelectItem: (itemId: string) => void;
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void;
  arcTarget?: ReturnType<typeof useDashboardPageForArcPresence>["arcTarget"];
  onAppCount?: ReturnType<typeof useDashboardPageForArcPresence>["onAppCount"];
  renderApp?: (props: PageAppRenderProps) => React.ReactNode;
  renderArcPage?: (pageId: ArcPageId) => React.ReactNode;
}) {
  const bandSlot = usePanelControlsSlot();
  const firstId = page.items[0]?.id ?? null;
  const resolvedItemId = activeItemId && page.items.some((item) => item.id === activeItemId) ? activeItemId : firstId;

  const openInWindow = useCallback(() => {
    const href = pageWindowHref(page.id, resolvedItemId && resolvedItemId !== firstId ? resolvedItemId : null);
    if (!href) return;
    // Not `noopener`: the standalone window hands app opens back to this window (`openFromAppWindow`).
    window.open(href, "_blank", APP_WINDOW_FEATURES);
  }, [page.id, resolvedItemId, firstId]);

  return (
    <>
      <PanelBandControls slot={bandSlot ?? null}>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className={PANEL_BAND_BUTTON}
              aria-label={`${page.title}: page menu`}
              title="Page menu"
              data-page-tab-menu={page.id}
            >
              <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            <DropdownMenuItem onSelect={openInWindow} data-page-open-window={page.id}>
              <ExternalLink className="mr-2 h-4 w-4" aria-hidden="true" />
              Open in a window
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </PanelBandControls>
      <PageView
        page={page}
        activeItemId={resolvedItemId}
        onSelectItem={onSelectItem}
        surface="panel"
        onWorkspaceOpen={onWorkspaceOpen}
        arcTarget={arcTarget}
        onAppCount={onAppCount}
        renderApp={renderApp}
        renderArcPage={renderArcPage}
      />
    </>
  );
}
