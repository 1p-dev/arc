/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/ProjectPicker", () => ({
  ProjectPicker: ({
    onChange,
    disabled,
  }: {
    onChange: (projectId: string) => void;
    disabled?: boolean;
  }) => (
    <button type="button" disabled={disabled} onClick={() => onChange("project-two")}>
      Move picker
    </button>
  ),
}));

vi.mock("@/components/sidebar/recent-chats/FolderPicker", () => ({
  FolderPicker: ({
    onChange,
    trigger,
  }: {
    onChange: (folderId: string | null) => void;
    trigger: ReactNode;
  }) => (
    <>
      {trigger}
      <button type="button" onClick={() => onChange("folder-two")}>
        Folder picker
      </button>
    </>
  ),
}));

import { SidebarChatSelectionControls } from "@/components/sidebar/recent-chats/SidebarChatSelectionControls";
import { SELECTION_LONG_PRESS_MS } from "@/components/sidebar/recent-chats/useChatSelectionGestures";
import { ChatRowsHarness, chatSession, installRowStubs } from "./helpers/sidebar-chat-rows";

describe("SidebarChatSelectionControls", () => {
  it("offers the bounded bulk actions without a select-all control", () => {
    const onHide = vi.fn();
    const onMoveToFolder = vi.fn();
    const onMoveToProject = vi.fn();
    const onCancelSelection = vi.fn();

    render(
      <SidebarChatSelectionControls
        selectedCount={2}
        busyAction={null}
        projectsEnabled
        destinationProjects={[{ id: "project-two", name: "Project two" }]}
        folders={[]}
        selectedFolderId={undefined}
        deleteSelectionOpen={false}
        deleteProgress={null}
        onHide={onHide}
        onMoveToFolder={onMoveToFolder}
        onCreateFolder={vi.fn(() => null)}
        onMoveToProject={onMoveToProject}
        onDeleteSelectionOpenChange={vi.fn()}
        onConfirmDelete={vi.fn()}
        onCancelSelection={onCancelSelection}
        onCancelDeleteProgress={vi.fn()}
      />,
    );

    expect(screen.getByText("2 selected")).toBeInTheDocument();
    expect(screen.queryByText(/select all/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Hide selected chats" }));
    fireEvent.click(screen.getByRole("button", { name: "Folder picker" }));
    fireEvent.click(screen.getByRole("button", { name: "Move picker" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(onHide).toHaveBeenCalledOnce();
    expect(onMoveToFolder).toHaveBeenCalledWith("folder-two");
    expect(onMoveToProject).toHaveBeenCalledWith("project-two");
    expect(onCancelSelection).toHaveBeenCalledOnce();
  });

  // Frank, 2026-11-17 (roll 123): the bar cut its count to "5 se..." at the default sidebar width. The widths are
  // proved in a browser (ui/e2e/selection-bar.spec.ts); this pins the shape that holds them.
  it("reads the count whole and spends its room on the buttons: Cancel is an icon, and the count cannot shrink", () => {
    render(
      <SidebarChatSelectionControls
        selectedCount={5}
        busyAction={null}
        projectsEnabled
        destinationProjects={[{ id: "project-two", name: "Project two" }]}
        folders={[]}
        selectedFolderId={undefined}
        deleteSelectionOpen={false}
        deleteProgress={null}
        onHide={vi.fn()}
        onMoveToFolder={vi.fn()}
        onCreateFolder={vi.fn(() => null)}
        onMoveToProject={vi.fn()}
        onDeleteSelectionOpenChange={vi.fn()}
        onConfirmDelete={vi.fn()}
        onCancelSelection={vi.fn()}
        onCancelDeleteProgress={vi.fn()}
      />,
    );

    const count = screen.getByText("5 selected");
    expect(count).toHaveClass("shrink-0", "whitespace-nowrap");
    expect(count).not.toHaveClass("truncate");
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancel.textContent).toBe("");
    expect(cancel).toHaveAttribute("title", "Cancel selection");
    // Every action is a 32px icon that can narrow; none keeps a label that would take the count's room.
    const actions = count.parentElement!.querySelectorAll("button[title]");
    expect(actions.length).toBeGreaterThanOrEqual(3);
    for (const button of actions) {
      expect(button.textContent?.trim()).toBe("");
      expect(button).toHaveClass("h-8", "shrink");
    }
  });

  it("omits the folder bulk action when project organisation is disabled", () => {
    render(
      <SidebarChatSelectionControls
        selectedCount={1}
        busyAction={null}
        projectsEnabled
        destinationProjects={[{ id: "project-two", name: "Project two" }]}
        projectOrganisation={false}
        folders={[]}
        selectedFolderId={undefined}
        deleteSelectionOpen={false}
        deleteProgress={null}
        onHide={vi.fn()}
        onMoveToFolder={vi.fn()}
        onCreateFolder={vi.fn(() => null)}
        onMoveToProject={vi.fn()}
        onDeleteSelectionOpenChange={vi.fn()}
        onConfirmDelete={vi.fn()}
        onCancelSelection={vi.fn()}
        onCancelDeleteProgress={vi.fn()}
      />,
    );

    expect(screen.queryByRole("button", { name: "Folder picker" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Move picker" })).toBeInTheDocument();
  });
});

describe("sidebar delete progress minimising", () => {
  const progress = {
    action: "trash" as const,
    completed: 2,
    total: 6,
    currentTitle: "Some chat",
    cancelRequested: false,
    preparing: false,
  };

  function renderProgress() {
    return render(
      <SidebarChatSelectionControls
        selectedCount={6}
        busyAction="trash"
        projectsEnabled={false}
        destinationProjects={[]}
        folders={[]}
        selectedFolderId={null}
        deleteSelectionOpen={false}
        deleteProgress={progress}
        onHide={vi.fn()}
        onMoveToFolder={vi.fn()}
        onCreateFolder={vi.fn()}
        onMoveToProject={vi.fn()}
        onDeleteSelectionOpenChange={vi.fn()}
        onConfirmDelete={vi.fn()}
        onCancelSelection={vi.fn()}
        onCancelDeleteProgress={vi.fn()}
      />,
    );
  }

  it("can be minimised, the same as a delete run started from Trash", () => {
    renderProgress();

    // Moving to Trash takes minutes on a big selection; the operator should be
    // able to put it down rather than watch it or abandon the page.
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Minimise progress" }));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

/**
 * The ways into selection mode now that the row's leading glyph is gone
 * (private-repo/1p/plans/ui-shell/ B40): Select in the row's menu, Ctrl or Cmd click, and a
 * long press on touch. Once in, the checkbox shows on every row and the bar's
 * gestures work as before; the right-click menu's way out is Cancel selection.
 */
describe("starting selection from a chat row (B40)", () => {
  const ALPHA = chatSession("agent:main:chat:alpha", "Alpha chat");
  const BETA = chatSession("agent:main:chat:beta", "Beta chat");
  const ENGRAM = chatSession("agent:engram:main", "Engram memory");
  const selection = () => screen.getByTestId("selection");
  const rowOf = (title: string) => screen.getByTitle(title).closest("[data-sidebar-navigation-row]") as HTMLElement;

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shows no checkbox and no leading glyph until selection starts, then a checkbox on every row", () => {
    installRowStubs();
    render(<ChatRowsHarness rows={[ALPHA, BETA]} />);
    expect(screen.queryByRole("button", { name: /^(Select|Deselect) / })).toBeNull();

    fireEvent.click(screen.getByTitle("Alpha chat"), { ctrlKey: true });
    expect(screen.getByRole("button", { name: "Select Alpha chat" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Select Beta chat" })).toHaveAttribute("aria-pressed", "false");
  });

  it("keeps one name on the checkbox and says the state once, by aria-pressed", () => {
    // "Deselect Alpha chat" with aria-pressed true read the state twice, and the
    // name a voice-control user speaks changed under them as they selected.
    installRowStubs();
    render(<ChatRowsHarness rows={[ALPHA, BETA]} />);
    fireEvent.click(screen.getByTitle("Alpha chat"), { ctrlKey: true });
    const beta = screen.getByRole("button", { name: "Select Beta chat" });
    expect(beta).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(beta);
    expect(screen.getByRole("button", { name: "Select Beta chat" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Select Alpha chat" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByRole("button", { name: /^Deselect / })).toBeNull();
  });

  it("starts with the row from Select in its right-click menu", () => {
    installRowStubs();
    render(<ChatRowsHarness rows={[ALPHA, BETA]} />);

    fireEvent.contextMenu(screen.getByText("Beta chat"));
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Select" }));
    expect(selection()).toHaveTextContent(BETA.key);
  });

  it("starts with the row from Select in its hover dots menu", () => {
    installRowStubs();
    render(<ChatRowsHarness rows={[ALPHA, BETA]} />);

    fireEvent.keyDown(screen.getByRole("button", { name: "Alpha chat chat actions" }), { key: "Enter" });
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Select" }));
    expect(selection()).toHaveTextContent(ALPHA.key);
  });

  it("starts with the row on Ctrl or Cmd click instead of opening the chat, and Ctrl click then adds", () => {
    installRowStubs();
    const openSession = vi.fn();
    const { unmount } = render(<ChatRowsHarness rows={[ALPHA, BETA]} openSession={openSession} />);

    fireEvent.click(screen.getByTitle("Beta chat"), { ctrlKey: true });
    expect(selection()).toHaveTextContent(BETA.key);
    fireEvent.click(screen.getByTitle("Alpha chat"), { ctrlKey: true });
    expect(selection()).toHaveTextContent(`${BETA.key},${ALPHA.key}`);
    expect(openSession).not.toHaveBeenCalled();
    unmount();

    render(<ChatRowsHarness rows={[ALPHA, BETA]} openSession={openSession} />);
    fireEvent.click(screen.getByTitle("Alpha chat"), { metaKey: true });
    expect(selection()).toHaveTextContent(ALPHA.key);
    expect(openSession).not.toHaveBeenCalled();

    // A plain click still opens a chat outside selection mode.
    cleanup();
    render(<ChatRowsHarness rows={[ALPHA, BETA]} openSession={openSession} />);
    fireEvent.click(screen.getByTitle("Alpha chat"));
    expect(openSession).toHaveBeenCalledWith(ALPHA.key, expect.anything());
    expect(selection()).toHaveTextContent("off");
  });

  it("starts with the row on a long touch press, and the lifting tap does not deselect it", () => {
    installRowStubs();
    vi.useFakeTimers();
    const openSession = vi.fn();
    render(<ChatRowsHarness rows={[ALPHA, BETA]} openSession={openSession} />);

    fireEvent.pointerDown(rowOf("Beta chat"), { pointerType: "touch", clientX: 40, clientY: 12 });
    act(() => vi.advanceTimersByTime(SELECTION_LONG_PRESS_MS));
    expect(selection()).toHaveTextContent(BETA.key);
    fireEvent.pointerUp(rowOf("Beta chat"), { pointerType: "touch" });
    fireEvent.click(screen.getByTitle("Beta chat"));
    expect(selection()).toHaveTextContent(BETA.key);
    expect(openSession).not.toHaveBeenCalled();

    // A short tap in selection mode toggles as before.
    fireEvent.pointerDown(rowOf("Alpha chat"), { pointerType: "touch" });
    fireEvent.pointerUp(rowOf("Alpha chat"), { pointerType: "touch" });
    fireEvent.click(screen.getByTitle("Alpha chat"));
    expect(selection()).toHaveTextContent(`${BETA.key},${ALPHA.key}`);
  });

  it("does not start on a short tap, a mouse press held long, or the Engram chat", () => {
    installRowStubs();
    vi.useFakeTimers();
    const openSession = vi.fn();
    render(<ChatRowsHarness rows={[ALPHA, ENGRAM]} openSession={openSession} />);

    fireEvent.pointerDown(rowOf("Alpha chat"), { pointerType: "touch" });
    fireEvent.pointerUp(rowOf("Alpha chat"), { pointerType: "touch" });
    act(() => vi.advanceTimersByTime(SELECTION_LONG_PRESS_MS * 2));
    expect(selection()).toHaveTextContent("off");

    fireEvent.pointerDown(rowOf("Alpha chat"), { pointerType: "mouse" });
    act(() => vi.advanceTimersByTime(SELECTION_LONG_PRESS_MS * 2));
    expect(selection()).toHaveTextContent("off");

    fireEvent.pointerDown(rowOf("Engram memory"), { pointerType: "touch" });
    act(() => vi.advanceTimersByTime(SELECTION_LONG_PRESS_MS * 2));
    fireEvent.click(screen.getByTitle("Engram memory"), { ctrlKey: true });
    expect(selection()).toHaveTextContent("off");
  });

  it("leaves selection mode from the right-click menu's Cancel selection", () => {
    installRowStubs();
    render(<ChatRowsHarness rows={[ALPHA, BETA]} initialSelected={[ALPHA.key]} />);

    fireEvent.contextMenu(screen.getByText("Beta chat"));
    const menu = screen.getByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: "Select" })).toBeNull();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Cancel selection" }));
    expect(selection()).toHaveTextContent("off");
    expect(screen.queryByRole("button", { name: /^(Select|Deselect) / })).toBeNull();
  });
});
