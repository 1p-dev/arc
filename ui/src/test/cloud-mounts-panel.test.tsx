/** @vitest-environment jsdom */

import { cleanup, render, screen, waitFor } from "@testing-library/react";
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
        defaultExpanded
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
        defaultExpanded
      />,
    );

    expect(
      await screen.findByText("Files are syncing in the background. Final totals appear when finished."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/0 files/u)).not.toBeInTheDocument();
  });
});
