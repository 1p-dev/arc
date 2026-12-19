/** @vitest-environment jsdom */

import { useRef, useState, type ReactElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import NavMenu from "@/components/nav/NavMenu";
import { MAIN_NAV, activeNavRoute, type NavNode } from "@/components/nav/nav-tree";
import { DeletePageAlertDialog } from "./PageConfirmDialogs";
import { buildDefaultDashboardPage, type AppPage } from "./page-types";
import { SidebarPageRowMenu } from "./SidebarPageRowMenu";
import { pageIdFromSidebarNavKey, sidebarPageNavNodes } from "./useSidebarPages";

beforeAll(() => {
  if (typeof globalThis.DOMRect === "undefined") {
    class PolyfillDOMRect {
      x: number;
      y: number;
      width: number;
      height: number;
      top: number;
      left: number;
      right: number;
      bottom: number;
      constructor(x = 0, y = 0, width = 0, height = 0) {
        this.x = x;
        this.y = y;
        this.width = width;
        this.height = height;
        this.top = y;
        this.left = x;
        this.right = x + width;
        this.bottom = y + height;
      }
      static fromRect(rect?: { x?: number; y?: number; width?: number; height?: number }) {
        return new PolyfillDOMRect(rect?.x, rect?.y, rect?.width, rect?.height);
      }
      toJSON() {
        return { x: this.x, y: this.y, width: this.width, height: this.height };
      }
    }
    (globalThis as unknown as { DOMRect: typeof PolyfillDOMRect }).DOMRect = PolyfillDOMRect;
  } else if (!globalThis.DOMRect.fromRect) {
    globalThis.DOMRect.fromRect = (rect?: { x?: number; y?: number; width?: number; height?: number }) =>
      new DOMRect(rect?.x ?? 0, rect?.y ?? 0, rect?.width ?? 0, rect?.height ?? 0);
  }
});

const P1 = "5c1f2a8e-3b4d-4e6f-8a9b-0c1d2e3f4a5b";
const P2 = "6d2e3b9f-4c5e-4f7a-9b0c-1d2e3f4a5b6c";

const PAGES: AppPage[] = [
  buildDefaultDashboardPage(true),
  {
    id: "spend",
    title: "Spend",
    onMenu: true,
    items: [{ id: "spend", title: "Spend", scope: "project", what: { kind: "app", ref: { source: "project", projectId: P1, name: "spend" } } }],
  },
  {
    id: "reading",
    title: "Reading",
    onMenu: true,
    items: [],
  },
  {
    id: "hidden-page",
    title: "Hidden",
    onMenu: false,
    items: [],
  },
];

function SidebarPageMenuHarness({
  onEdit,
  onHide,
  onDelete,
}: {
  onEdit: (pageId: string) => void;
  onHide: (pageId: string) => void;
  onDelete: (pageId: string) => void;
}) {
  const [deletingPage, setDeletingPage] = useState<AppPage | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const nodes = sidebarPageNavNodes(PAGES, { enabled: true, allProjects: true });
  const pagesById = new Map(PAGES.map((p) => [p.id, p]));

  return (
    <>
      <NavMenu
        tree={nodes}
        pathname="/pages/spend"
        onToggle={vi.fn()}
        onNavigate={vi.fn()}
        shape="row"
        renderRowWrapper={(node: NavNode, row) => {
          const pageId = pageIdFromSidebarNavKey(node.key);
          const page = pageId ? pagesById.get(pageId) : null;
          if (!page) return row;
          return (
            <SidebarPageRowMenu
              page={page}
              onEdit={(target) => onEdit(target.id)}
              onHide={(target) => onHide(target.id)}
              onRequestDelete={(target, rowEl) => {
                returnFocusRef.current = rowEl;
                setDeletingPage(target);
              }}
            >
              {row as ReactElement}
            </SidebarPageRowMenu>
          );
        }}
      />
      <DeletePageAlertDialog
        open={Boolean(deletingPage)}
        pageTitle={deletingPage?.title ?? ""}
        returnFocusTo={returnFocusRef}
        onOpenChange={(open) => {
          if (!open) setDeletingPage(null);
        }}
        onConfirm={() => {
          if (!deletingPage) return;
          const id = deletingPage.id;
          setDeletingPage(null);
          onDelete(id);
        }}
      />
    </>
  );
}

describe("sidebar own page rows and right-click menu", () => {
  afterEach(cleanup);

  it("appends onMenu own pages opening /pages/<pageId>, filters single-project pages by project, and marks active row", () => {
    const p1Nodes = sidebarPageNavNodes(PAGES, { enabled: true, allProjects: false, scopeProjectId: P1 });
    expect(p1Nodes.map((n) => ({ key: n.key, to: n.to, label: n.label }))).toEqual([
      { key: "page-spend", to: "/pages/spend", label: "Spend" },
      { key: "page-reading", to: "/pages/reading", label: "Reading" },
    ]);

    // In another concrete project, single-project app page for P1 hides while multi/empty pages stay
    const p2Nodes = sidebarPageNavNodes(PAGES, { enabled: true, allProjects: false, scopeProjectId: P2 });
    expect(p2Nodes.map((n) => n.key)).toEqual(["page-reading"]);

    // In All projects, every onMenu own page shows
    const allNodes = sidebarPageNavNodes(PAGES, { enabled: true, allProjects: true });
    expect(allNodes.map((n) => n.key)).toEqual(["page-spend", "page-reading"]);

    // Longest-prefix selection marks the own page row on both /pages/<id> and /pages/<id>/<itemId>
    const tree = [...MAIN_NAV, ...p1Nodes];
    expect(activeNavRoute(tree, "/pages/spend")).toBe("/pages/spend");
    expect(activeNavRoute(tree, "/pages/spend/weekly")).toBe("/pages/spend");
  });

  it("confirms Delete page from the sidebar right-click menu, returns focus on Cancel, and deletes on confirm", async () => {
    const onEdit = vi.fn();
    const onHide = vi.fn();
    const onDelete = vi.fn();

    render(
      <MemoryRouter initialEntries={["/pages/spend"]}>
        <SidebarPageMenuHarness onEdit={onEdit} onHide={onHide} onDelete={onDelete} />
      </MemoryRouter>,
    );

    const spendLink = screen.getByRole("link", { name: "Spend" });
    expect(spendLink).toHaveAttribute("href", "/pages/spend");
    expect(spendLink).toHaveAttribute("data-sidebar-navigation-current", "true");

    // Edit page and Hide from sidebar act directly
    fireEvent.contextMenu(spendLink);
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit page" }));
    expect(onEdit).toHaveBeenCalledWith("spend");

    fireEvent.contextMenu(spendLink);
    fireEvent.click(screen.getByRole("menuitem", { name: "Hide from sidebar" }));
    expect(onHide).toHaveBeenCalledWith("spend");

    // Delete page opens AlertDialog; Cancel does not delete and returns focus to the sidebar row
    fireEvent.contextMenu(spendLink);
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete page" }));
    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByText("Delete Spend?")).toBeInTheDocument();
    expect(within(dialog).getByText("Its tabs go with it. The apps stay.")).toBeInTheDocument();
    expect(onDelete).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(spendLink));

    // Reopen and confirm Delete -> calls onDelete once
    fireEvent.contextMenu(spendLink);
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete page" }));
    const confirmDialog = screen.getByRole("alertdialog");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Delete" }));
    expect(onDelete).toHaveBeenCalledWith("spend");
    expect(onDelete).toHaveBeenCalledTimes(1);
  });
});
