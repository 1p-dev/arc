/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Tabs beside a page with no chat (private-repo/1p/plans/panels/ ruling 35): a file the page
// opens is a tab on the right, kept in this browser per page, with the chat's
// toggle, sidebar float and phone behaviour. The workspace pop-up is retired.

const device = vi.hoisted(() => ({ mobile: false }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => device.mobile }));

// The host's own tabs are tested in panels.test.tsx; here it only shows what it is given.
vi.mock("@/components/panels/PanelHost", () => ({
  default: ({ panels, onOpenFiles, onHide }: {
    panels: { state: { tabs: { id: string; title: string }[]; activeTabId: string | null }; close: (id: string) => void };
    onOpenFiles?: () => void;
    onHide?: () => void;
  }) => (
    <div data-testid="host">
      {panels.state.tabs.map((tab) => (
        <button key={tab.id} type="button" aria-current={tab.id === panels.state.activeTabId} onClick={() => panels.close(tab.id)}>
          close {tab.title}
        </button>
      ))}
      {onOpenFiles ? <button type="button" onClick={onOpenFiles}>plus</button> : null}
      {onHide ? <button type="button" onClick={onHide}>back to the page</button> : null}
    </div>
  ),
}));

// The panel library needs a real layout to resize; this test is about wiring.
vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children: React.ReactNode }) => children,
  ResizablePanel: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("react-resizable-panels", () => ({ PanelResizeHandle: () => null }));

const api = vi.hoisted(() => ({
  listNamedWorkspaceFiles: vi.fn(async () => ({
    root: "",
    path: "",
    entries: [
      { name: "notes.md", path: "notes.md", kind: "file" as const, size: 10, modifiedAt: "2026-10-13T00:00:00Z" },
      { name: "docs", path: "docs", kind: "directory" as const, childCount: 1, modifiedAt: "2026-10-13T00:00:00Z" },
    ],
  })),
}));
vi.mock("@/gateway/jobsApi", () => ({ useJobsApi: () => api }));
vi.mock("@/gateway/useOrchestrationEvents", () => ({ useOrchestrationEvents: () => undefined }));

import { SidebarCollapseProvider, useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { PageWithTabs } from "@/components/panels/PageWithTabs";
import { openLocalTab, resetLocalPanelsForTest, useLocalPanels } from "@/components/panels/local-panels";
import { usePageTabs } from "@/components/panels/page-tabs-context";
import { usePanelsToggle } from "@/lib/panels-toggle-store";
import WorkspaceExplorer from "@/components/workspace/WorkspaceExplorer";

beforeEach(() => {
  localStorage.clear();
  resetLocalPanelsForTest();
  device.mobile = false;
});
afterEach(() => cleanup());

function Probe() {
  const { overrideHidden } = useSidebarCollapse();
  const toggle = usePanelsToggle();
  return (
    <>
      <span data-testid="sidebar">{overrideHidden ? "float" : "pinned"}</span>
      <span data-testid="toggle">{toggle?.mode ?? "none"}</span>
      {toggle ? <button type="button" onClick={toggle.onToggle}>toggle</button> : null}
    </>
  );
}

function Opener({ path }: { path: string }) {
  const pageTabs = usePageTabs();
  return (
    <button type="button" onClick={() => pageTabs?.open({ kind: "file", title: path, source: { workspaceId: "ws1", path } })}>
      open {path}
    </button>
  );
}

function page(children: React.ReactNode, files = true) {
  return (
    <MemoryRouter initialEntries={["/workspaces/ws1"]}>
      <SidebarCollapseProvider>
        <Probe />
        <PageWithTabs scope="workspace:ws1" files={files ? { workspaceId: "ws1", title: "Site" } : null}>
          {children}
        </PageWithTabs>
      </SidebarCollapseProvider>
    </MemoryRouter>
  );
}

describe("a page's tabs in this browser", () => {
  function Tabs({ onReady }: { onReady: (api: ReturnType<typeof useLocalPanels>) => void }) {
    onReady(useLocalPanels("agent:a1"));
    return null;
  }

  it("opens, focuses the same file again, closes to the neighbour and keeps what a tab shows", async () => {
    let tabs!: ReturnType<typeof useLocalPanels>;
    render(<Tabs onReady={(api) => (tabs = api)} />);
    await act(async () => {
      await tabs.open({ kind: "file", title: "a.md", source: { workspaceId: "w", path: "a.md" } });
      await tabs.open({ kind: "file", title: "b.md", source: { workspaceId: "w", path: "b.md" } });
      // The same file at other lines: the tab comes forward and takes the lines.
      await tabs.open({ kind: "file", title: "a.md", source: { workspaceId: "w", path: "a.md", line: 4 } });
    });
    expect(tabs.state.tabs.map((t) => t.title)).toEqual(["a.md", "b.md"]);
    expect(tabs.activeTab?.source).toEqual({ workspaceId: "w", path: "a.md", line: 4 });

    // The band's "+": a fresh tab even for the same folder.
    await act(async () => {
      await tabs.open({ kind: "folder", title: "Files", source: { workspaceId: "w", path: "" } });
      await tabs.open({ kind: "folder", title: "Files", source: { workspaceId: "w", path: "" }, fresh: true });
    });
    expect(tabs.state.tabs).toHaveLength(4);

    const folder = tabs.state.tabs[2];
    act(() => tabs.saveView(folder.id, { folder: "docs", selected: "docs/x.md" }));
    act(() => tabs.saveView(folder.id, { selected: null }));
    expect(tabs.state.tabs[2].view).toEqual({ folder: "docs" });

    act(() => tabs.focus(folder.id));
    act(() => tabs.close(folder.id));
    expect(tabs.activeTab?.title).toBe("b.md");

    // Kept in this browser: a fresh read of the store finds the same tabs.
    resetLocalPanelsForTest();
    let again!: ReturnType<typeof useLocalPanels>;
    cleanup();
    render(<Tabs onReady={(api) => (again = api)} />);
    expect(again.state.tabs.map((t) => t.title)).toEqual(["a.md", "b.md", "Files"]);
    expect(again.activeTab?.title).toBe("b.md");
  });
});

describe("PageWithTabs on the desktop", () => {
  it("opens a tab beside the page, floats the sidebar, and the toggle hides and brings back the stack", () => {
    render(page(<Opener path="notes.md" />));
    expect(screen.queryByTestId("host")).toBeNull();
    // No tab yet, but the page has a workspace: the toggle opens its files.
    expect(screen.getByTestId("toggle").textContent).toBe("files");
    expect(screen.getByTestId("sidebar").textContent).toBe("pinned");

    fireEvent.click(screen.getByText("open notes.md"));
    expect(screen.getByTestId("host")).toBeTruthy();
    expect(screen.getByText("close notes.md")).toBeTruthy();
    expect(screen.getByTestId("sidebar").textContent).toBe("float");
    expect(screen.getByTestId("toggle").textContent).toBe("hide");

    fireEvent.click(screen.getByText("toggle"));
    expect(screen.queryByTestId("host")).toBeNull();
    expect(screen.getByTestId("toggle").textContent).toBe("show");
    expect(screen.getByTestId("sidebar").textContent).toBe("pinned");
    expect(localStorage.getItem("player-one:page-tabs-collapsed:workspace:ws1")).toBe("1");

    // A file opened while collapsed brings the stack back.
    fireEvent.click(screen.getByText("open notes.md"));
    expect(screen.getByTestId("host")).toBeTruthy();

    // The last tab closed: the page is whole again.
    fireEvent.click(screen.getByText("close notes.md"));
    expect(screen.queryByTestId("host")).toBeNull();
    expect(screen.getByTestId("sidebar").textContent).toBe("pinned");
    expect(screen.getByTestId("toggle").textContent).toBe("files");
  });

  it("opens the page's files from the toggle when no tab is open, and the band's + opens another", () => {
    render(page(<span />));
    fireEvent.click(screen.getByText("toggle"));
    expect(screen.getByText("close Site")).toBeTruthy();
    fireEvent.click(screen.getByText("plus"));
    expect(screen.getAllByText("close Site")).toHaveLength(2);
  });

  it("shows no toggle on a page without a workspace until a tab is open, and gives everything back when it goes", () => {
    const view = render(page(<Opener path="a.md" />, false));
    expect(screen.getByTestId("toggle").textContent).toBe("none");
    fireEvent.click(screen.getByText("open a.md"));
    expect(screen.getByTestId("toggle").textContent).toBe("hide");
    view.rerender(
      <MemoryRouter initialEntries={["/workspaces/ws1"]}>
        <SidebarCollapseProvider>
          <Probe />
        </SidebarCollapseProvider>
      </MemoryRouter>,
    );
    expect(screen.getByTestId("toggle").textContent).toBe("none");
  });
});

describe("PageWithTabs on a phone", () => {
  it("covers the page with the tabs once something opens, with a way back and a button back to them", () => {
    device.mobile = true;
    openLocalTab("workspace:ws1", { kind: "file", title: "old.md", source: { workspaceId: "ws1", path: "old.md" } });
    render(page(<Opener path="notes.md" />));
    // Tabs kept from before do not cover the page by themselves.
    expect(screen.queryByTestId("host")).toBeNull();
    expect(screen.getByRole("button", { name: "Tabs (1)" })).toBeTruthy();

    fireEvent.click(screen.getByText("open notes.md"));
    expect(screen.getByTestId("host")).toBeTruthy();
    fireEvent.click(screen.getByText("back to the page"));
    expect(screen.queryByTestId("host")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Tabs (2)" }));
    expect(screen.getByTestId("host")).toBeTruthy();
  });
});

describe("a file clicked in a workspace listing", () => {
  function Where() {
    const location = useLocation();
    return <span data-testid="where">{`${location.pathname}${location.search}`}</span>;
  }

  it("opens as a tab beside a page with tabs, never the retired pop-up", async () => {
    render(page(<WorkspaceExplorer namedWorkspaceId="ws1" mode="full" />));
    fireEvent.click(await screen.findByText("notes.md"));
    expect(screen.getByText("close notes.md")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("goes to the workspace's own page, with the file open, from a page without tabs", async () => {
    render(
      <MemoryRouter initialEntries={["/somewhere"]}>
        <Routes>
          <Route path="*" element={<><WorkspaceExplorer namedWorkspaceId="ws1" mode="full" /><Where /></>} />
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByText("notes.md"));
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe("/workspaces/ws1?file=notes.md"));
  });
});
