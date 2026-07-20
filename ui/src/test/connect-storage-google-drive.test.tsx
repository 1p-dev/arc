/** @vitest-environment jsdom */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  navigate: vi.fn(),
  connectLegacyOAuth: vi.fn(),
  connectGoogleDrive: vi.fn(),
  listWorkspaceProviders: vi.fn(),
  listRemotes: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock("react-router-dom", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return { ...actual, useNavigate: () => state.navigate };
});

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ selectedProjectId: "project-a" }),
}));

vi.mock("@/gateway/jobsApi", async () => {
  const actual = await vi.importActual<typeof import("@/gateway/jobsApi")>("@/gateway/jobsApi");
  return {
    ...actual,
    useJobsApi: () => ({
      connectGoogleDrive: state.connectGoogleDrive,
      listWorkspaceProviders: state.listWorkspaceProviders,
      listRemotes: state.listRemotes,
    }),
  };
});

vi.mock("@/hooks/useOAuthConnect", () => ({
  useOAuthConnect: () => ({ connect: state.connectLegacyOAuth }),
}));

vi.mock("sonner", () => ({ toast: state.toast }));

import ConnectStorageButton from "@/components/ConnectStorageButton";

const DRIVE_USER_EMAIL = "drive-user@example.test"; // pii-ok -- reserved placeholder domain
const FIRST_EMAIL = "first@example.test"; // pii-ok -- reserved placeholder domain
const SECOND_EMAIL = "second@example.test"; // pii-ok -- reserved placeholder domain

const remote = {
  id: "remote-a",
  remoteName: "gdrive-logical-a",
  provider: "gdrive" as const,
  label: `Google Drive (${DRIVE_USER_EMAIL})`,
  createdAt: "2026-07-20T00:00:00.000Z",
};

async function chooseGoogleDrive(): Promise<void> {
  await waitFor(() => expect(state.listWorkspaceProviders).toHaveBeenCalled());
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Connect storage" }));
  });
  const drive = await screen.findByText("Connect to Google Drive");
  expect(screen.getByText("Drive read/write access for folder sync")).toBeTruthy();
  await act(async () => {
    fireEvent.click(drive);
    await Promise.resolve();
  });
}

describe("ConnectStorageButton Google Drive flow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.listWorkspaceProviders.mockResolvedValue([
      { provider: "gdrive", displayName: "Google Drive", configured: false, kind: "oauth" },
    ]);
  });

  afterEach(() => {
    document.body.style.overflow = "";
  });

  it("opens the durable setup chat when Drive is not ready", async () => {
    state.connectGoogleDrive.mockResolvedValue({
      status: "setup_required",
      reason: "missing_scope",
      sessionKey: "agent:main:aa:11111111-1111-4111-8111-111111111111",
    });

    render(<ConnectStorageButton />);
    await chooseGoogleDrive();

    await waitFor(() => {
      expect(state.connectGoogleDrive).toHaveBeenCalledWith({
        projectId: "project-a",
      });
    });
    expect(state.navigate).toHaveBeenCalledWith(
      "/chat/agent/main/aa/11111111-1111-4111-8111-111111111111",
    );
    expect(state.connectLegacyOAuth).not.toHaveBeenCalled();
  });

  it("returns a ready remote directly to the existing folder-picker flow", async () => {
    state.connectGoogleDrive.mockResolvedValue({ status: "connected", remote });
    const onRemoteConnected = vi.fn();

    render(<ConnectStorageButton onRemoteConnected={onRemoteConnected} />);
    await chooseGoogleDrive();

    await waitFor(() => expect(onRemoteConnected).toHaveBeenCalledWith(remote));
    expect(state.toast.success).toHaveBeenCalledWith("Connected Google Drive.");
    expect(state.listRemotes).not.toHaveBeenCalled();
  });

  it("asks which account to use when several Workspace connections are ready", async () => {
    state.connectGoogleDrive
      .mockResolvedValueOnce({
        status: "choose_account",
        accounts: [
          { connectionId: "connection-a", accountEmail: FIRST_EMAIL },
          { connectionId: "connection-b", accountEmail: SECOND_EMAIL },
        ],
      })
      .mockResolvedValueOnce({ status: "connected", remote });

    render(<ConnectStorageButton />);
    await chooseGoogleDrive();
    const secondAccount = await screen.findByRole("button", { name: /second@example\.test/u });
    await act(async () => {
      fireEvent.click(secondAccount);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(state.connectGoogleDrive).toHaveBeenLastCalledWith({
        projectId: "project-a",
        connectionId: "connection-b",
      });
    });
  });
});
