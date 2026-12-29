import { useCallback, useRef, useState, type ReactElement, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { NavNode } from "@/components/nav/nav-tree";
import { DeletePageAlertDialog } from "@/components/pages/PageConfirmDialogs";
import { SidebarPageEditor } from "@/components/pages/SidebarPageEditor";
import { SidebarPageRowMenu } from "@/components/pages/SidebarPageRowMenu";
import { pageHref, type AppPage } from "@/components/pages/page-types";
import { pageIdFromSidebarNavKey, useSidebarPages } from "@/components/pages/useSidebarPages";

/**
 * The person's own pages: the entries of those on the menu, and the editor and the question before one is deleted, which
 * an entry's menu on the app rail opens. `dialogs` is drawn once, outside the column.
 */
export function useSidebarPageRows() {
  const location = useLocation();
  const navigate = useNavigate();
  const sidebarPages = useSidebarPages();
  const [editingPageId, setEditingPageId] = useState<string | null>(null);
  const editingPage = editingPageId ? sidebarPages.pagesById.get(editingPageId) ?? null : null;
  const [deletingSidebarPage, setDeletingSidebarPage] = useState<AppPage | null>(null);
  const deleteSidebarRowRef = useRef<HTMLElement | null>(null);

  const handleDeleteSidebarPage = useCallback(
    async (pageId: string) => {
      const deleted = await sidebarPages.deletePage(pageId);
      if (!deleted) return;
      const targetPath = pageHref(pageId);
      if (location.pathname === targetPath || location.pathname.startsWith(`${targetPath}/`)) {
        navigate("/dashboard", { replace: true });
      }
    },
    [location.pathname, navigate, sidebarPages],
  );

  /** Asks first. `returnFocusTo` is the rail's entry the question came from. */
  const requestDelete = (pageId: string, returnFocusTo: HTMLElement | null) => {
    deleteSidebarRowRef.current = returnFocusTo;
    setDeletingSidebarPage(sidebarPages.pagesById.get(pageId) ?? null);
  };

  const renderPageRowWrapper = useCallback(
    (node: NavNode, row: ReactNode) => {
      const pageId = pageIdFromSidebarNavKey(node.key);
      if (!pageId) return row;
      const page = sidebarPages.pagesById.get(pageId);
      if (!page) return row;
      return (
        <SidebarPageRowMenu
          page={page}
          onEdit={(target) => setEditingPageId(target.id)}
          onHide={(target) => void sidebarPages.updatePage({ id: target.id, onMenu: false })}
          onRequestDelete={(target, rowEl) => {
            deleteSidebarRowRef.current = rowEl;
            setDeletingSidebarPage(target);
          }}
        >
          {row as ReactElement}
        </SidebarPageRowMenu>
      );
    },
    [sidebarPages],
  );

  const dialogs = (
    <>
      {editingPage ? (
        <SidebarPageEditor
          page={editingPage}
          onClose={() => setEditingPageId(null)}
          onUpdate={sidebarPages.updatePage}
          onDelete={() => handleDeleteSidebarPage(editingPage.id)}
        />
      ) : null}

      <DeletePageAlertDialog
        open={Boolean(deletingSidebarPage)}
        pageTitle={deletingSidebarPage?.title ?? ""}
        returnFocusTo={deleteSidebarRowRef}
        onOpenChange={(open) => {
          if (!open) setDeletingSidebarPage(null);
        }}
        onConfirm={() => {
          if (!deletingSidebarPage) return;
          const id = deletingSidebarPage.id;
          setDeletingSidebarPage(null);
          return handleDeleteSidebarPage(id);
        }}
      />
    </>
  );

  const { nodes, pages } = sidebarPages;
  return { nodes, pages, pagesRead: sidebarPages.pagesRead, editPage: setEditingPageId, requestDelete, renderPageRowWrapper, dialogs };
}
