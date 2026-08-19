/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  project: {
    enabled: true,
    allProjects: false,
    ready: true,
    lastProjectId: "project-1",
    scopeProjectId: "project-1" as string | undefined,
    requireProjectId: vi.fn<() => string | null>(),
  },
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
  useProject: () => state.project,
}));

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
  },
}));

import CloudFoldersDialog from "@/components/workspace/CloudFoldersDialog";
import { TooltipProvider } from "@/components/ui/tooltip";

const REMOTE = {
  id: "remote-1",
  remoteName: "drive",
  provider: "gdrive" as const,
  createdAt: "2026-07-20T16:50:40.000Z",
};

const ONEDRIVE_REMOTE = {
  ...REMOTE,
  provider: "onedrive" as const,
};

describe("CloudFoldersDialog capacity guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.project.enabled = true;
    state.project.allProjects = false;
    state.project.ready = true;
    state.project.lastProjectId = "project-1";
    state.project.scopeProjectId = "project-1";
    state.project.requireProjectId.mockImplementation(() => state.project.scopeProjectId ?? null);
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

  async function expectGuardReason(control: HTMLElement, reason: string): Promise<void> {
    const trigger = control.parentElement;
    expect(trigger).not.toBeNull();
    fireEvent.focus(trigger!);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(reason);
    fireEvent.blur(trigger!);
    await waitFor(() => expect(screen.queryByRole("tooltip")).not.toBeInTheDocument());
  }

  it("disables every folder action in All projects with the correct reason", async () => {
    state.project.allProjects = true;
    state.project.scopeProjectId = undefined;
    render(
      <TooltipProvider delayDuration={0}>
        <CloudFoldersDialog
          open
          workspaceId="workspace-1"
          remotes={[ONEDRIVE_REMOTE]}
          mounts={[]}
          onClose={vi.fn()}
          onChanged={vi.fn()}
        />
      </TooltipProvider>,
    );

    expect(await screen.findByRole("checkbox", { name: "Sync Entire drive" })).toBeDisabled();

    const newFolder = screen.getByTitle("New folder in drive root");
    expect(newFolder).toBeDisabled();
    await expectGuardReason(newFolder, "Choose a project to create one");

    const addSite = screen.getByRole("button", { name: "Add a SharePoint site…" });
    expect(addSite).toBeDisabled();
    await expectGuardReason(addSite, "Pick a single project first");

    const attach = screen.getByRole("button", { name: /Attach.*folders?/u });
    expect(attach).toBeDisabled();
    await expectGuardReason(attach, "Pick a single project first");

    expect(state.api.listRemoteDir).not.toHaveBeenCalled();
    expect(state.api.preflightMounts).not.toHaveBeenCalled();
    expect(state.api.addMountPoint).not.toHaveBeenCalled();
  });

  it("disables a pending capacity confirmation if scope becomes All projects", async () => {
    state.api.preflightMounts.mockResolvedValue({
      applies: true,
      decision: "warn",
      remoteBytes: 30,
      files: 2,
      sizelessFiles: 0,
      availableBytes: 100,
      fractionOfAvailable: 0.3,
      message: "This cloud folder contains about 30 GB.",
    });

    const renderDialog = () => (
      <TooltipProvider delayDuration={0}>
        <CloudFoldersDialog
          open
          workspaceId="workspace-1"
          remotes={[REMOTE]}
          mounts={[]}
          onClose={vi.fn()}
          onChanged={vi.fn()}
        />
      </TooltipProvider>
    );
    const { rerender } = render(renderDialog());

    await selectFolderAndAttach();
    expect(await screen.findByText("Use a large amount of workspace storage?")).toBeInTheDocument();

    state.project.allProjects = true;
    state.project.scopeProjectId = undefined;
    rerender(renderDialog());

    const confirm = screen.getByRole("button", { name: "Attach and sync" });
    expect(confirm).toBeDisabled();
    await expectGuardReason(confirm, "Pick a single project first");
    fireEvent.click(confirm);
    expect(state.api.addMountPoint).not.toHaveBeenCalled();
  });
});
