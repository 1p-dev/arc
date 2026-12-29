import { useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { LayoutDashboard, Loader2, Plus, Trash2 } from "lucide-react";
import { useRibbonPages } from "@/components/apps/useAppsList";
import EmptyState from "@/components/EmptyState";
import PageHeader from "@/components/PageHeader";
import PageShell from "@/components/PageShell";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { Switch } from "@/components/ui/switch";
import { useProject } from "@/contexts/ProjectContext";
import { cn } from "@/lib/utils";
import type { CreateAppPageParams } from "./apps-pages-api";
import { NewPageDialog } from "./NewPageDialog";
import { DeletePageAlertDialog } from "./PageConfirmDialogs";
import { DEFAULT_DASHBOARD_PAGE_ID, pageHref, type AppPage } from "./page-types";
import { useAllPageApps, useAppPages } from "./useAppPages";

export interface AppsPagesTabProps {
  stickyHeader: React.ReactNode;
}

function tabsSummary(page: AppPage): string {
  if (page.items.length === 0) return "No tabs yet";
  return page.items.map((item) => item.title).join(", ");
}

/**
 * Manage > Apps > Pages tab (`/apps/pages`): lists every configurable page with its tabs,
 * an On the sidebar switch (disabled for the built-in Dashboard), and New page.
 */
export function AppsPagesTab({ stickyHeader }: AppsPagesTabProps) {
  const navigate = useNavigate();
  const { projects } = useProject();
  const { pages, ready, isPending, isError, refetch, createPage, updatePage, deletePage } = useAppPages();
  const ribbon = useRibbonPages();
  const [newOpen, setNewOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [deletingPage, setDeletingPage] = useState<AppPage | null>(null);
  const deleteTriggerRef = useRef<HTMLButtonElement | null>(null);
  const { apps } = useAllPageApps(newOpen);

  const failed = isError || ribbon.isError;
  const loading = !failed && (isPending || !ready || ribbon.isPending || !ribbon.ready);
  const retry = () => {
    void refetch();
    if (ribbon.isError) void ribbon.refetch();
  };

  const handleToggleMenu = async (page: AppPage, onMenu: boolean) => {
    if (page.id === DEFAULT_DASHBOARD_PAGE_ID) return;
    setBusyId(page.id);
    try {
      if (ribbon.useRibbon) {
        await ribbon.setOnSidebar(page.id, onMenu);
      } else {
        await updatePage({ id: page.id, onMenu });
      }
    } finally {
      setBusyId((current) => (current === page.id ? null : current));
    }
  };

  const handleCreate = async (params: CreateAppPageParams): Promise<boolean> => {
    const previousIds = new Set(pages.map((entry) => entry.id));
    const nextPages = await createPage(params);
    if (!nextPages) return false;
    const created = nextPages.find((entry) => !previousIds.has(entry.id)) ?? nextPages[nextPages.length - 1];
    if (created) {
      navigate(pageHref(created.id));
    }
    return true;
  };

  const handleConfirmDelete = async () => {
    if (!deletingPage) return;
    const target = deletingPage;
    setDeletingPage(null);
    setBusyId(target.id);
    try {
      await deletePage(target.id);
    } finally {
      setBusyId((current) => (current === target.id ? null : current));
    }
  };

  return (
    <PageShell
      fullBleedHeader
      stickyHeader={stickyHeader}
      pageHeader={
        <PageHeader
          icon={LayoutDashboard}
          title={ready ? `Pages (${pages.length})` : "Pages"}
          description="Pages on your sidebar, each one app or a row of tabs."
          actions={
            <Button type="button" onClick={() => setNewOpen(true)}>
              <Plus className="mr-1.5 h-4 w-4" aria-hidden />
              New page
            </Button>
          }
        />
      }
    >
      <div data-assist-surface="Pages">
        {loading ? (
          <div role="status" className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
            <Loader2 aria-hidden className="h-4 w-4 animate-spin" />
            Loading pages...
          </div>
        ) : failed ? (
          <Notice tone="danger" accent>
            <NoticeText>Could not load your pages.</NoticeText>
            <NoticeEnd>
              <Button type="button" size="sm" variant="secondary" className="h-8 text-xs" onClick={retry}>
                Try again
              </Button>
            </NoticeEnd>
          </Notice>
        ) : pages.length === 0 ? (
          <EmptyState
            icon={LayoutDashboard}
            title="No pages yet"
            description="Create a page to hold one app or a row of tabs on your sidebar."
          />
        ) : (
          <ul aria-label="Pages" className={cn(SECTION_LIST_CLASS, "overflow-hidden")}>
            {pages.map((page) => {
              const isDashboard = page.id === DEFAULT_DASHBOARD_PAGE_ID;
              return (
                <li
                  key={page.id}
                  data-page-row={page.id}
                  className="flex items-center gap-3 px-4 py-3"
                >
                  <LayoutDashboard className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                  <div className="min-w-0 flex-1">
                    <Link
                      to={pageHref(page.id)}
                      className="block truncate text-sm font-medium text-foreground underline-offset-2 hover:underline"
                    >
                      {page.title}
                    </Link>
                    <p className="truncate text-xs text-muted-foreground">{tabsSummary(page)}</p>
                  </div>
                  <span className="text-xs text-muted-foreground">On the sidebar</span>
                  <Switch
                    checked={ribbon.isOnSidebar(page)}
                    disabled={isDashboard || busyId === page.id}
                    aria-label={`${page.title}: on the sidebar`}
                    onCheckedChange={(checked) => void handleToggleMenu(page, checked)}
                  />
                  {isDashboard ? null : (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 shrink-0 text-muted-foreground hover:text-destructive"
                      disabled={busyId === page.id}
                      aria-label={`Delete ${page.title}`}
                      title="Delete page"
                      onClick={(event) => {
                        deleteTriggerRef.current = event.currentTarget;
                        setDeletingPage(page);
                      }}
                    >
                      <Trash2 className="h-4 w-4" aria-hidden />
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <NewPageDialog
        open={newOpen}
        onOpenChange={setNewOpen}
        apps={apps}
        projects={projects}
        onCreate={handleCreate}
      />
      <DeletePageAlertDialog
        open={Boolean(deletingPage)}
        pageTitle={deletingPage?.title ?? ""}
        busy={deletingPage !== null && busyId === deletingPage.id}
        returnFocusTo={deleteTriggerRef}
        onOpenChange={(open) => {
          if (!open) setDeletingPage(null);
        }}
        onConfirm={handleConfirmDelete}
      />
    </PageShell>
  );
}
