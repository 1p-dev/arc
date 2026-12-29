/** @vitest-environment jsdom */

import { useRef, useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAIN_NAV, activeNavRoute } from "@/components/nav/nav-tree";
import { DeletePageAlertDialog } from "./PageConfirmDialogs";
import { SidebarPageRowMenu } from "./SidebarPageRowMenu";
import { buildDefaultDashboardPage, type AppPage } from "./page-types";
import { sidebarPageNavNodes } from "./useSidebarPages";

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

/** Something that asks before it deletes the page "Spend", as an entry on the app rail does. */
function DeleteSpend({ onDelete }: { onDelete: () => void }) {
  const [open, setOpen] = useState(false);
  const asked = useRef<HTMLElement | null>(null);
  return (
    <>
      <button type="button" ref={(element) => { asked.current = element; }} onClick={() => setOpen(true)}>Spend</button>
      <DeletePageAlertDialog
        open={open}
        pageTitle="Spend"
        returnFocusTo={asked}
        onOpenChange={setOpen}
        onConfirm={() => {
          setOpen(false);
          onDelete();
        }}
      />
    </>
  );
}

describe("the person's own pages", () => {
  beforeEach(() => {
    if (typeof globalThis.DOMRect === "undefined") {
      class DOMRectStub {
        constructor(
          public x = 0,
          public y = 0,
          public width = 0,
          public height = 0,
        ) {}
        get left() { return this.x; }
        get top() { return this.y; }
        get right() { return this.x + this.width; }
        get bottom() { return this.y + this.height; }
        static fromRect(rect: DOMRectInit = {}) {
          return new DOMRectStub(rect.x ?? 0, rect.y ?? 0, rect.width ?? 0, rect.height ?? 0);
        }
        toJSON() {
          return { x: this.x, y: this.y, width: this.width, height: this.height, left: this.left, top: this.top, right: this.right, bottom: this.bottom };
        }
      }
      vi.stubGlobal("DOMRect", DOMRectStub);
    }
  });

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

  it("asks before a page is deleted, gives the focus back on Cancel, and deletes on confirm", async () => {
    const onDelete = vi.fn();
    render(<DeleteSpend onDelete={onDelete} />);
    const spend = screen.getByRole("button", { name: "Spend" });

    fireEvent.click(spend);
    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByText("Delete Spend?")).toBeInTheDocument();
    expect(within(dialog).getByText("Its tabs go with it. The apps stay.")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(spend));

    fireEvent.click(spend);
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it("exposes Edit, Hide from sidebar, and Delete in the Compact Sidebar right-click menu", async () => {
    const onEdit = vi.fn();
    const onHide = vi.fn();
    const onRequestDelete = vi.fn();
    const spendPage = PAGES.find((p) => p.id === "spend")!;
    render(
      <SidebarPageRowMenu
        page={spendPage}
        onEdit={onEdit}
        onHide={onHide}
        onRequestDelete={onRequestDelete}
      >
        <a data-sidebar-navigation-row href="/pages/spend">Spend</a>
      </SidebarPageRowMenu>,
    );
    const link = screen.getByRole("link", { name: "Spend" });
    fireEvent.contextMenu(link);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit page" }));
    expect(onEdit).toHaveBeenCalledWith(spendPage);

    fireEvent.contextMenu(link);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Hide from sidebar" }));
    expect(onHide).toHaveBeenCalledWith(spendPage);

    fireEvent.contextMenu(link);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete page" }));
    expect(onRequestDelete).toHaveBeenCalledWith(spendPage, link);
  });
});
