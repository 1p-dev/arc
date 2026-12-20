/** @vitest-environment jsdom */

/**
 * An unindexed Workspace can be indexed from its Knowledge tab.
 *
 * The button was removed on 2026-07-30 while the skills still sent operators
 * to it, so a project Workspace could not be indexed at all (mai, 2026-10-27:
 * Mai told the operator to attach Fold here and the option did not exist).
 * Pinned: the prompt shows only when nothing is attached, indexing waits for a
 * confirmation that names the cost, and a confirmed index reaches `fold.attach`
 * with the Workspace and tells the page to reload its binding.
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fold = vi.hoisted(() => ({
  attachWorkspace: vi.fn(async () => ({ id: "p1", name: "Generation One" })),
  getWorkspaceProject: vi.fn(async () => ({ id: "p1", name: "Generation One" })),
  getWorkspaceStats: vi.fn(async () => null),
}));

vi.mock("@/gateway/foldApi", () => ({ useFoldApi: () => fold }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { default: FoldPanel } = await import("@/components/workspace/FoldPanel");

function renderPanel(foldProjectId?: string, onIndexed = vi.fn()) {
  render(
    <MemoryRouter>
      <FoldPanel
        workspaceId="ws-1"
        workspaceName="Generation One"
        foldProjectId={foldProjectId}
        onIndexed={onIndexed}
        defaultExpanded
      />
    </MemoryRouter>,
  );
  return onIndexed;
}

beforeEach(() => {
  fold.attachWorkspace.mockClear();
});

describe("Knowledge tab on an unindexed Workspace", () => {
  it("offers to index it, and indexes only after the cost is confirmed", async () => {
    const onIndexed = renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Index this workspace" }));

    expect(screen.getByText("Index Generation One?")).toBeTruthy();
    expect(screen.getByText(/uses tokens in proportion to the workspace's size/)).toBeTruthy();
    expect(fold.attachWorkspace).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Index workspace" }));
    await waitFor(() => expect(onIndexed).toHaveBeenCalledTimes(1));
    expect(fold.attachWorkspace).toHaveBeenCalledWith({ workspaceId: "ws-1", initialIndex: true });
  });

  it("does not index when the confirmation is cancelled", () => {
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Index this workspace" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(fold.attachWorkspace).not.toHaveBeenCalled();
  });

  it("shows no index button on a Workspace that is already indexed", async () => {
    renderPanel("p1");
    expect(await screen.findByText("Generation One")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Index this workspace" })).toBeNull();
  });
});
