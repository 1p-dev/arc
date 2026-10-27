/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  api: {
    getMountProgress: vi.fn(),
    getMountHistory: vi.fn(),
    resyncMount: vi.fn(),
    syncWorkspaceAll: vi.fn(),
    removeMountPoint: vi.fn(),
  },
}));

vi.mock("@/gateway/jobsApi", () => ({
  useJobsApi: () => state.api,
}));

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
  },
}));

import CloudMountsPanel from "@/components/workspace/CloudMountsPanel";

const RUNNING_MOUNT = {
  id: "mount-1",
  workspaceId: "workspace-1",
  remoteId: "remote-1",
  remotePath: "Player One",
  localSubPath: "Google Drive",
  direction: "bisync" as const,
  createdAt: "2026-07-20T16:50:41.000Z",
  lastSync: {
    status: "running" as const,
    startedAt: "2026-07-20T16:50:41.000Z",
  },
};

const REMOTE = {
  id: "remote-1",
  remoteName: "drive",
  provider: "gdrive" as const,
  createdAt: "2026-07-20T16:50:40.000Z",
};

describe("CloudMountsPanel progress", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("refreshes a server-started mount when its operation has finished", async () => {
    state.api.getMountProgress.mockResolvedValue({ running: false });
    const onChanged = vi.fn();

    render(
      <CloudMountsPanel
        workspaceId="workspace-1"
        mounts={[RUNNING_MOUNT]}
        remotes={[REMOTE]}
        onAddFolders={vi.fn()}
        onChanged={onChanged}
      />,
    );

    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
  });

  it("does not show false zero counters for a background child transfer", async () => {
    state.api.getMountProgress.mockResolvedValue({
      running: true,
      liveStatsAvailable: false,
      stats: null,
    });

    render(
      <CloudMountsPanel
        workspaceId="workspace-1"
        mounts={[RUNNING_MOUNT]}
        remotes={[REMOTE]}
        onAddFolders={vi.fn()}
        onChanged={vi.fn()}
      />,
    );

    expect(
      await screen.findByText("Files are syncing in the background. Final totals appear when finished."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/0 files/u)).not.toBeInTheDocument();
  });
});

const DONE_MOUNT = {
  ...RUNNING_MOUNT,
  id: "mount-2",
  remotePath: "Generation One",
  localSubPath: "Google Drive (jo@example.com)/Generation One",
  lastSync: { status: "done" as const, startedAt: "2026-07-20T16:50:41.000Z", completedAt: "2026-07-20T16:51:00.000Z" },
};
const LABELLED_REMOTE = { ...REMOTE, label: "Google Drive (jo@example.com)" };

function renderPanel(props: Partial<Parameters<typeof CloudMountsPanel>[0]> = {}) {
  return render(
    <CloudMountsPanel
      workspaceId="workspace-1"
      mounts={[DONE_MOUNT]}
      remotes={[LABELLED_REMOTE]}
      onAddFolders={vi.fn()}
      onChanged={vi.fn()}
      {...props}
    />,
  );
}

/**
 * The row in the Dashboard's style (operator, 2026-10-27: the old strip was
 * "old and bad looking"): the folder's name, then the account, the direction
 * and the last sync in one muted line; Sync now is the one button, and
 * history, full resync and detach sit in the row's menu, each asking first.
 */
describe("CloudMountsPanel rows", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.api.getMountProgress.mockResolvedValue({ running: false });
  });

  afterEach(() => {
    cleanup();
  });

  it("names the folder, then its account, direction and last sync, on the Dashboard's card", () => {
    const { container } = renderPanel();
    const row = container.querySelector<HTMLElement>("[data-cloud-mount-row]")!;
    expect(within(row).getByText("Generation One")).toBeInTheDocument();
    expect(within(row).getByText("Google Drive (jo@example.com)")).toBeInTheDocument();
    expect(within(row).getByText("Two-way")).toBeInTheDocument();
    expect(row.querySelector("[data-cloud-mount-status='done']")?.textContent).toMatch(/^Synced /);
    expect(within(row).getByRole("button", { name: /Sync now/ })).toBeInTheDocument();
    // No raw path pairing and no inline Yes/No strip any more.
    expect(row.textContent).not.toContain("→");
    expect(container.firstElementChild).toHaveClass("rounded-2xl", "bg-card", "shadow-surface");
  });

  it("opens the folder's local copy in Files from its name", () => {
    const onOpenFolder = vi.fn();
    renderPanel({ onOpenFolder });
    fireEvent.click(screen.getByRole("button", { name: "Generation One" }));
    expect(onOpenFolder).toHaveBeenCalledWith("Google Drive (jo@example.com)/Generation One");
  });

  it("syncs from the row's one button", async () => {
    state.api.syncWorkspaceAll.mockResolvedValue([{ status: "done" }]);
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: /Sync now/ }));
    await waitFor(() => expect(state.api.syncWorkspaceAll).toHaveBeenCalledWith("workspace-1", undefined, "mount-2"));
  });

  it("shows the classified failure under the folder and counts it in the heading", () => {
    renderPanel({
      mounts: [
        {
          ...DONE_MOUNT,
          lastSync: {
            status: "failed" as const,
            startedAt: "2026-07-20T16:50:41.000Z",
            friendlyError: "Google Drive refused the sign-in. Reconnect the account.",
            error: "raw rclone text",
          },
        },
      ],
    });
    expect(screen.getByText("Google Drive refused the sign-in. Reconnect the account.")).toHaveClass("text-destructive");
    expect(screen.getByText("1 failing")).toBeInTheDocument();
  });

  async function openRowMenu() {
    const trigger = screen.getByRole("button", { name: "More for Generation One" });
    await act(async () => {
      fireEvent.keyDown(trigger, { key: "Enter" });
      await Promise.resolve();
    });
    return await screen.findByRole("menu");
  }

  it("detaches only after the house dialog is answered, from the row's menu", async () => {
    state.api.removeMountPoint.mockResolvedValue(undefined);
    renderPanel();
    const menu = await openRowMenu();
    expect(within(menu).getByRole("menuitem", { name: /Sync history/ })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: /Full resync/ })).toBeInTheDocument();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Detach/ }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Detach Generation One?")).toBeInTheDocument();
    expect(state.api.removeMountPoint).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Detach" }));
    await waitFor(() => expect(state.api.removeMountPoint).toHaveBeenCalledWith("workspace-1", "mount-2"));
  });

  it("offers a full resync only on a two-way folder", async () => {
    renderPanel({ mounts: [{ ...DONE_MOUNT, direction: "pull" as const }] });
    const menu = await openRowMenu();
    expect(within(menu).queryByRole("menuitem", { name: /Full resync/ })).toBeNull();
    expect(screen.getByText("Download only")).toBeInTheDocument();
  });

  it("says what to do when nothing syncs yet", () => {
    renderPanel({ mounts: [] });
    expect(screen.getByText("No folders sync into this workspace yet. Add folders to choose some.")).toBeInTheDocument();
    cleanup();
    renderPanel({ mounts: [], remotes: [] });
    expect(screen.getByText("No cloud storage connected yet. Connect storage, then choose its folders.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Add folders/ })).toBeNull();
  });
});
