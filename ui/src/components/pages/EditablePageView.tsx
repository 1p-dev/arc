import { useCallback, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { ArcTargetState } from "@/components/apps/useArcTarget";
import { useProject } from "@/contexts/ProjectContext";
import type { AppAddress } from "@/lib/app-routes";
import { AddTabDialog } from "./AddTabDialog";
import { EditPageSheet } from "./EditPageSheet";
import { PageView, type PageAppRenderProps } from "./PageView";
import type { UpdateAppPageParams } from "./apps-pages-api";
import {
  DEFAULT_DASHBOARD_PAGE_ID,
  pageHref,
  type AppPage,
  type ArcPageId,
  type PageItem,
} from "./page-types";
import { useWholeSiteConfirm } from "./site-wide-confirm";
import { useAllPageApps, useAppPages } from "./useAppPages";

export interface EditablePageViewProps {
  /** The page rendered on screen (may hide arc-only Live arc tabs while no arc runs). */
  displayPage: AppPage;
  /** The full stored page definition edited by + and ⋯ so hidden tabs are never dropped on write. */
  storedPage: AppPage;
  activeItemId?: string | null;
  initialTab?: string | null;
  onSelectItem: (itemId: string) => void;
  underCorner?: boolean;
  arcTarget?: ArcTargetState;
  eagerSlotKeys?: readonly string[];
  onAppCount?: (appRef: AppAddress, view: string, n: number) => void;
  renderApp?: (props: PageAppRenderProps) => React.ReactNode;
  renderArcPage?: (pageId: ArcPageId) => React.ReactNode;
}

/**
 * Shared configurable page host combining `PageView` with working + (Add a tab) and ⋯ (Edit page) controls
 * backed by `apps.pages.*`. Used by both Dashboard and `/pages/:pageId`.
 */
export function EditablePageView({
  displayPage,
  storedPage,
  activeItemId,
  initialTab,
  onSelectItem,
  underCorner = false,
  arcTarget,
  eagerSlotKeys,
  onAppCount,
  renderApp,
  renderArcPage,
}: EditablePageViewProps) {
  const navigate = useNavigate();
  const { projects } = useProject();
  const { updatePage, deletePage, resetPage } = useAppPages();

  const [addOpen, setAddOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const { apps } = useAllPageApps(addOpen || editOpen);
  const { checkWholeSiteConfirm, confirmWholeSite } = useWholeSiteConfirm(apps);

  const handleAddTab = useCallback(
    async (newItem: PageItem): Promise<boolean> => {
      const nextItems = [...storedPage.items, newItem];
      const updated = await updatePage({ id: storedPage.id, items: nextItems });
      if (!updated) return false;
      onSelectItem(newItem.id);
      return true;
    },
    [onSelectItem, storedPage.id, storedPage.items, updatePage],
  );

  const handleUpdatePage = useCallback(
    async (params: UpdateAppPageParams) => {
      const updated = await updatePage(params);
      if (!updated) return;
      if (params.items && activeItemId && !params.items.some((item) => item.id === activeItemId)) {
        navigate(pageHref(storedPage.id), { replace: true });
      }
    },
    [activeItemId, navigate, storedPage.id, updatePage],
  );

  const handleRemoveItem = useCallback(
    (itemId: string) => {
      const nextItems = storedPage.items.filter((item) => item.id !== itemId);
      void handleUpdatePage({ id: storedPage.id, items: nextItems });
    },
    [handleUpdatePage, storedPage.id, storedPage.items],
  );

  const handleKeepItemToProject = useCallback(
    (itemId: string) => {
      const nextItems = storedPage.items.map((item) =>
        item.id === itemId ? { ...item, scope: "project" as const } : item,
      );
      void handleUpdatePage({ id: storedPage.id, items: nextItems });
    },
    [handleUpdatePage, storedPage.id, storedPage.items],
  );

  const handleReset = useCallback(async () => {
    const updated = await resetPage(DEFAULT_DASHBOARD_PAGE_ID);
    if (updated) {
      setEditOpen(false);
      navigate("/dashboard", { replace: true });
    }
  }, [navigate, resetPage]);

  const handleDelete = useCallback(async () => {
    const updated = await deletePage(storedPage.id);
    if (updated) {
      setEditOpen(false);
      navigate("/dashboard", { replace: true });
    }
  }, [deletePage, navigate, storedPage.id]);

  return (
    <>
      <PageView
        page={displayPage}
        activeItemId={activeItemId}
        initialTab={initialTab}
        onSelectItem={onSelectItem}
        onAddTab={() => setAddOpen(true)}
        onEditPage={() => setEditOpen(true)}
        onRemoveItem={handleRemoveItem}
        onKeepItemToProject={handleKeepItemToProject}
        eagerSlotKeys={eagerSlotKeys}
        underCorner={underCorner}
        arcTarget={arcTarget}
        onAppCount={onAppCount}
        renderApp={renderApp}
        renderArcPage={renderArcPage}
      />
      <AddTabDialog
        open={addOpen}
        onOpenChange={setAddOpen}
        apps={apps}
        projects={projects}
        existingItems={storedPage.items}
        onAdd={handleAddTab}
        onCheckWholeSiteConfirm={checkWholeSiteConfirm}
        onConfirmWholeSite={confirmWholeSite}
      />
      <EditPageSheet
        open={editOpen}
        onOpenChange={setEditOpen}
        page={storedPage}
        apps={apps}
        projects={projects}
        onUpdate={handleUpdatePage}
        onAddTab={() => {
          setEditOpen(false);
          setAddOpen(true);
        }}
        onReset={storedPage.id === DEFAULT_DASHBOARD_PAGE_ID ? handleReset : undefined}
        onDelete={storedPage.id !== DEFAULT_DASHBOARD_PAGE_ID ? handleDelete : undefined}
        onCheckWholeSiteConfirm={checkWholeSiteConfirm}
        onConfirmWholeSite={confirmWholeSite}
      />
    </>
  );
}
