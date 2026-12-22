import { useCallback, useEffect } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { PageView, type PageAppRenderProps } from "@/components/pages/PageView";
import { pageWindowHref } from "@/components/pages/apps-pages-api";
import { DEFAULT_DASHBOARD_PAGE_ID, readPageTabParam, type AppPage, type ArcPageId } from "@/components/pages/page-types";
import { useAppPage, useDashboardPageForArcPresence } from "@/components/pages/useAppPages";
import { Button } from "@/components/ui/button";

/**
 * A configurable page in a window of its own, with no sidebar or shell chrome: `/pages/window/:pageId` (including
 * `/pages/window/dashboard`) and `/pages/window/:pageId/:itemId`. Follows this device's theme via the root
 * `ThemeProvider` and `AppView`'s `useAppContext`, matching `AppWindowPage`.
 */
export default function PageWindowPage({
  renderApp,
  renderArcPage,
}: {
  renderApp?: (props: PageAppRenderProps) => React.ReactNode;
  renderArcPage?: (pageId: ArcPageId) => React.ReactNode;
} = {}) {
  const { pageId = "", itemId } = useParams<{ pageId: string; itemId?: string }>();
  const lookup = useAppPage(pageId);

  useEffect(() => {
    document.documentElement.dataset.pageWindow = pageId;
    return () => {
      delete document.documentElement.dataset.pageWindow;
    };
  }, [pageId]);

  if (lookup.status === "loading") {
    return (
      <div className="flex h-dvh w-full items-center justify-center bg-background p-6 text-sm text-muted-foreground" data-page-window={pageId} role="status">
        Opening page…
      </div>
    );
  }

  if (lookup.status === "missing") {
    return (
      <div className="flex h-dvh w-full flex-col items-center justify-center gap-3 bg-background p-6 text-center text-sm" data-page-window={pageId} role="status">
        <p className="max-w-sm text-muted-foreground">This page is no longer here</p>
        <Button type="button" variant="outline" size="sm" onClick={() => window.close()}>
          Close
        </Button>
      </div>
    );
  }

  if (lookup.status === "error") {
    return (
      <div className="flex h-dvh w-full flex-col items-center justify-center gap-3 bg-background p-6 text-center text-sm" data-page-window={pageId} role="alert">
        <p className="max-w-sm text-muted-foreground">{lookup.message}</p>
        <Button type="button" variant="outline" size="sm" onClick={() => window.close()}>
          Close
        </Button>
      </div>
    );
  }

  const page = lookup.page;
  return (
    <div className="h-dvh w-full bg-background" data-page-window={page.id}>
      {page.id === DEFAULT_DASHBOARD_PAGE_ID ? (
        <DashboardPageWindowBody
          key={page.id}
          page={page}
          itemId={itemId}
          renderApp={renderApp}
          renderArcPage={renderArcPage}
        />
      ) : (
        <ReadyPageWindowBody
          key={page.id}
          page={page}
          itemId={itemId}
          renderApp={renderApp}
          renderArcPage={renderArcPage}
        />
      )}
    </div>
  );
}

function DashboardPageWindowBody({
  page,
  itemId,
  renderApp,
  renderArcPage,
}: {
  page: AppPage;
  itemId?: string;
  renderApp?: (props: PageAppRenderProps) => React.ReactNode;
  renderArcPage?: (pageId: ArcPageId) => React.ReactNode;
}) {
  const { page: filteredPage, arcTarget, onAppCount } = useDashboardPageForArcPresence(page, itemId);
  return (
    <ReadyPageWindowBody
      page={filteredPage}
      itemId={itemId}
      arcTarget={arcTarget}
      onAppCount={onAppCount}
      renderApp={renderApp}
      renderArcPage={renderArcPage}
    />
  );
}

function ReadyPageWindowBody({
  page,
  itemId,
  arcTarget,
  onAppCount,
  renderApp,
  renderArcPage,
}: {
  page: AppPage;
  itemId?: string;
  arcTarget?: ReturnType<typeof useDashboardPageForArcPresence>["arcTarget"];
  onAppCount?: ReturnType<typeof useDashboardPageForArcPresence>["onAppCount"];
  renderApp?: (props: PageAppRenderProps) => React.ReactNode;
  renderArcPage?: (pageId: ArcPageId) => React.ReactNode;
}) {
  const navigate = useNavigate();
  const { search } = useLocation();
  const initialTab = readPageTabParam(search);
  const firstId = page.items[0]?.id ?? null;
  const activeId = itemId && page.items.some((item) => item.id === itemId) ? itemId : firstId;

  const handleSelectItem = useCallback(
    (nextId: string) => {
      const href = pageWindowHref(page.id, nextId === firstId ? null : nextId);
      if (href) navigate(href, { replace: true });
    },
    [page.id, firstId, navigate],
  );

  return (
    <PageView
      page={page}
      activeItemId={activeId}
      initialTab={initialTab}
      onSelectItem={handleSelectItem}
      surface="window"
      arcTarget={arcTarget}
      onAppCount={onAppCount}
      renderApp={renderApp}
      renderArcPage={renderArcPage}
    />
  );
}
