/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  api: {
    listRemoteDir: vi.fn(),
    preflightMounts: vi.fn(),
    addMountPoint: vi.fn(),
    mkdirRemote: vi.fn(),
  },
}));

vi.mock("@/gateway/jobsApi", () => ({
  useJobsApi: () => state.api,
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ selectedProjectId: "project-1" }),
}));

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
  },
}));

import CloudFoldersDialog from "@/components/workspace/CloudFoldersDialog";

const REMOTE = {
  id: "remote-1",
  remoteName: "drive",
  provider: "gdrive" as const,
  createdAt: "2026-07-20T16:50:40.000Z",
};

describe("CloudFoldersDialog capacity guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.api.listRemoteDir.mockResolvedValue([{ name: "Folder A", path: "Folder A" }]);
    state.api.addMountPoint.mockResolvedValue({
      id: "mount-1",
      workspaceId: "workspace-1",
      remoteId: "remote-1",
      remotePath: "Folder A",
      localSubPath: "Google Drive/Folder A",
      direction: "bisync",
      createdAt: "2026-07-20T16:51:00.000Z",
    });
  });

  afterEach(() => {
    cleanup();
  });

  async function selectFolderAndAttach(): Promise<void> {
    fireEvent.click(await screen.findByRole("checkbox", { name: "Sync Folder A" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Attach 1 folder" }));
      await Promise.resolve();
    });
  }

  it("asks for confirmation above 20% before adding the mount", async () => {
    state.api.preflightMounts.mockResolvedValue({
      applies: true,
      decision: "warn",
      remoteBytes: 30,
      files: 2,
      sizelessFiles: 0,
      availableBytes: 100,
      fractionOfAvailable: 0.3,
      message: "This cloud folder contains about 30 GB, which may use 30% of the 100 GB currently available.",
    });

    render(
      <CloudFoldersDialog
        open
        workspaceId="workspace-1"
        remotes={[REMOTE]}
        mounts={[]}
        onClose={vi.fn()}
        onChanged={vi.fn()}
      />,
    );

    await selectFolderAndAttach();

    expect(await screen.findByText("Use a large amount of workspace storage?")).toBeInTheDocument();
    expect(state.api.addMountPoint).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Attach and sync" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(state.api.addMountPoint).toHaveBeenCalledWith(
      expect.objectContaining({ capacityConfirmed: true }),
    ));
  });

  it("stops the attachment at 95% without offering an override", async () => {
    state.api.preflightMounts.mockResolvedValue({
      applies: true,
      decision: "block",
      remoteBytes: 95,
      files: 2,
      sizelessFiles: 0,
      availableBytes: 100,
      fractionOfAvailable: 0.95,
      message: "This cloud folder contains about 95 GB, which would use 95% of the 100 GB currently available.",
    });

    render(
      <CloudFoldersDialog
        open
        workspaceId="workspace-1"
        remotes={[REMOTE]}
        mounts={[]}
        onClose={vi.fn()}
        onChanged={vi.fn()}
      />,
    );

    await selectFolderAndAttach();

    expect(await screen.findByText("Not enough workspace storage")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Attach and sync" })).not.toBeInTheDocument();
    expect(state.api.addMountPoint).not.toHaveBeenCalled();
  });
});
