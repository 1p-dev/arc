/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A page's file tab steps through its folder, on the band and with ← and →,
// in the order the person's listing shows (planning/panels ruling 39: the
// operator wanted the retired pop-up's slideshow back).

vi.mock("@/components/right-panel/FilePreviewPane", () => ({
  default: (props: { target: { path: string } }) => <div data-testid="file-pane">{props.target.path}</div>,
}));
vi.mock("@/components/right-panel/UrlPreviewPane", () => ({ default: () => null }));
vi.mock("@/components/right-panel/FlowdownPane", () => ({ default: () => null }));
vi.mock("@/components/right-panel/ForgePane", () => ({ default: () => null }));
vi.mock("@/components/right-panel/ProviderApprovalPane", () => ({ default: () => null }));
vi.mock("@/components/workspace/WorkspaceExplorer", () => ({ default: () => null }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ httpBaseUrl: "https://gateway.test" }) }));

const at = (name: string, modifiedAt: string) => ({ name, path: `photos/${name}`, kind: "file" as const, size: 1, modifiedAt });
const api = vi.hoisted(() => ({ listNamedWorkspaceFiles: vi.fn() }));
vi.mock("@/gateway/jobsApi", () => ({ useJobsApi: () => api }));

import PanelHost from "@/components/panels/PanelHost";
import { openLocalTab, resetLocalPanelsForTest, useLocalPanels } from "@/components/panels/local-panels";
import type { PanelsApi } from "@/components/panels/usePanels";

beforeEach(() => {
  localStorage.clear();
  resetLocalPanelsForTest();
  // The listing sorted by name, ascending, as the person last chose.
  localStorage.setItem("workspace-sort-key", "name");
  localStorage.setItem("workspace-sort-dir", "asc");
  api.listNamedWorkspaceFiles.mockReset();
  api.listNamedWorkspaceFiles.mockResolvedValue({
    root: "",
    path: "photos",
    entries: [
      at("c.jpg", "2026-10-01"),
      { name: "old", path: "photos/old", kind: "directory" as const, childCount: 2, modifiedAt: "2026-10-01" },
      at("a.jpg", "2026-10-03"),
      at("b.jpg", "2026-10-02"),
    ],
  });
});
afterEach(() => cleanup());

function Page({ chat }: { chat?: PanelsApi }) {
  const local = useLocalPanels("workspace:ws1");
  return <PanelHost panels={chat ?? local} />;
}

describe("a page's file tab", () => {
  it("steps through the folder in the listing's order, on the band and with the arrow keys", async () => {
    openLocalTab("workspace:ws1", { kind: "file", title: "b.jpg", source: { workspaceId: "ws1", path: "photos/b.jpg" } });
    render(<Page />);
    expect(await screen.findByText("2 / 3")).toBeTruthy();
    expect(api.listNamedWorkspaceFiles).toHaveBeenCalledWith("ws1", "photos", false);

    fireEvent.click(screen.getByRole("button", { name: "Next file" }));
    expect(screen.getByTestId("file-pane").textContent).toBe("photos/c.jpg");
    expect(screen.getByText("3 / 3")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Next file" }) as HTMLButtonElement).disabled).toBe(true);
    // The tab follows the file: its name, in the same place, still one tab.
    expect(document.querySelectorAll("[data-panels-tab]")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Close c.jpg" })).toBeTruthy();

    const content = screen.getByTestId("file-pane").parentElement!.closest("[tabindex='-1']")!;
    fireEvent.keyDown(content, { key: "ArrowLeft" });
    fireEvent.keyDown(content, { key: "ArrowLeft" });
    expect(screen.getByTestId("file-pane").textContent).toBe("photos/a.jpg");
    expect(screen.getByText("1 / 3")).toBeTruthy();
  });

  it("keeps the pager just left of full screen, at one width while paging", async () => {
    openLocalTab("workspace:ws1", { kind: "file", title: "b.jpg", source: { workspaceId: "ws1", path: "photos/b.jpg" } });
    render(<Page />);
    await screen.findByText("2 / 3");
    // Its own slot, after the tab's other controls and right before full screen (operator, 2026-10-26).
    const pager = document.querySelector("[data-panels-pager]")!;
    expect(pager.parentElement!.hasAttribute("data-panels-pager-slot")).toBe(true);
    expect(document.querySelector("[data-panels-controls] [data-panels-pager]")).toBeNull();
    expect(pager.parentElement!.nextElementSibling!.getAttribute("aria-label")).toBe("Full screen");
    // The count sits over an invisible copy of its widest form, in tabular figures, so its width never changes.
    const sizer = pager.querySelector("[aria-hidden='true'].invisible")!;
    expect(sizer.textContent).toBe("8 / 8");
    expect(sizer.parentElement!.className).toContain("tabular-nums");
  });

  it("leaves arrow keys typed in a field alone", async () => {
    openLocalTab("workspace:ws1", { kind: "file", title: "b.jpg", source: { workspaceId: "ws1", path: "photos/b.jpg" } });
    render(<Page />);
    await screen.findByText("2 / 3");
    const content = screen.getByTestId("file-pane").parentElement!.closest("[tabindex='-1']")!;
    const field = document.createElement("textarea");
    content.appendChild(field);
    fireEvent.keyDown(field, { key: "ArrowRight" });
    expect(screen.getByTestId("file-pane").textContent).toBe("photos/b.jpg");
  });

  it("steps a chat's file tab through its saved view, which the agent hears, and back to its own file", async () => {
    const saveView = vi.fn();
    const chat = (view?: Record<string, string>): PanelsApi => ({
      state: {
        tabs: [{ id: "t1", kind: "file", title: "b.jpg", source: { workspaceId: "ws1", path: "photos/b.jpg" }, view, openedBy: "agent", openedAt: 1 }],
        activeTabId: "t1",
        rev: 1,
      },
      loaded: true,
      activeTab: null,
      open: vi.fn(),
      focus: vi.fn(),
      close: vi.fn(),
      saveView,
      fileSaved: vi.fn(),
    });
    const view = render(<Page chat={chat()} />);
    await screen.findByText("2 / 3");
    fireEvent.click(screen.getByRole("button", { name: "Next file" }));
    expect(saveView).toHaveBeenLastCalledWith("t1", { selected: "photos/c.jpg", scroll: null });

    // The runtime's answer: the tab now shows c.jpg, named by it.
    view.rerender(<Page chat={chat({ selected: "photos/c.jpg" })} />);
    await act(async () => undefined);
    expect(screen.getByTestId("file-pane").textContent).toBe("photos/c.jpg");
    expect(screen.getByRole("button", { name: "Close c.jpg" })).toBeTruthy();
    await waitFor(() => expect(screen.getByText("3 / 3")).toBeTruthy());

    // Back to the file the agent opened: the selection is cleared rather than set to it.
    fireEvent.click(screen.getByRole("button", { name: "Previous file" }));
    expect(saveView).toHaveBeenLastCalledWith("t1", { selected: null, scroll: null });
  });
});
