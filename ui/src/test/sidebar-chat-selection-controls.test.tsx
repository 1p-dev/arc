/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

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
