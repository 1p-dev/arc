import { useCallback } from "react";
import { Navigate, useLocation, useNavigate, useParams } from "react-router-dom";
import { LayoutDashboard, Loader2 } from "lucide-react";
import EmptyState from "@/components/EmptyState";
import { EditablePageView } from "@/components/pages/EditablePageView";
import { DEFAULT_DASHBOARD_PAGE_ID, pageHref, readPageTabParam } from "@/components/pages/page-types";
import { useAppPages } from "@/components/pages/useAppPages";
import { Button } from "@/components/ui/button";

/**
 * Operator's own configurable page at `/pages/:pageId` and `/pages/:pageId/:itemId`,
 * rendered through the shared `PageView` and backed by `apps.pages.list`.
 */
export default function CustomPage() {
  const navigate = useNavigate();
  const { search } = useLocation();
  const { pageId, itemId } = useParams<{ pageId?: string; itemId?: string }>();
  const { pages, ready, isPending } = useAppPages();
  const initialTab = readPageTabParam(search);

  const page = pageId ? pages.find((entry) => entry.id === pageId) ?? null : null;
  const firstId = page?.items[0]?.id;
  const activeId = page && itemId && page.items.some((item) => item.id === itemId) ? itemId : firstId;

  const handleSelectItem = useCallback(
    (nextId: string) => {
      if (!page) return;
      navigate(nextId === firstId ? pageHref(page.id) : pageHref(page.id, nextId));
    },
    [firstId, navigate, page],
  );

  if (pageId === DEFAULT_DASHBOARD_PAGE_ID) {
    return <Navigate to={`${pageHref(DEFAULT_DASHBOARD_PAGE_ID, itemId)}${search}`} replace />;
  }

  if (!page) {
    if (!ready && isPending) {
      return (
        <div role="status" className="page-backdrop flex h-full items-center justify-center gap-2 bg-background text-sm text-muted-foreground">
          <Loader2 aria-hidden className="h-4 w-4 animate-spin" />
          Loading page...
        </div>
      );
    }
    return (
      <div className="page-backdrop flex h-full items-center justify-center bg-background">
        <EmptyState
          size="lg"
          icon={LayoutDashboard}
          title="Page not found"
          description="This page may have been deleted or renamed."
          action={
            <Button type="button" variant="secondary" onClick={() => navigate("/apps/pages")}>
              View pages
            </Button>
          }
        />
      </div>
    );
  }

  return (
    <EditablePageView
      displayPage={page}
      storedPage={page}
      activeItemId={activeId}
      initialTab={initialTab}
      onSelectItem={handleSelectItem}
    />
  );
}
