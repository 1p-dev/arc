/** @vitest-environment jsdom */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  project: {
    enabled: true,
    allProjects: false,
    ready: true,
    lastProjectId: "project-a",
    scopeProjectId: "project-a" as string | undefined,
    requireProjectId: vi.fn<() => string | null>(),
  },
  navigate: vi.fn(),
  connectCloudDrive: vi.fn(),
  listWorkspaceProviders: vi.fn(),
  listRemotes: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
  open: vi.fn(),
}));

vi.mock("react-router-dom", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return { ...actual, useNavigate: () => state.navigate };
});

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => state.project,
}));

vi.mock("@/gateway/jobsApi", async () => {
  const actual = await vi.importActual<typeof import("@/gateway/jobsApi")>("@/gateway/jobsApi");
  return {
    ...actual,
    useJobsApi: () => ({
      connectCloudDrive: state.connectCloudDrive,
      listWorkspaceProviders: state.listWorkspaceProviders,
      listRemotes: state.listRemotes,
    }),
  };
});

vi.mock("sonner", () => ({ toast: state.toast }));

import ConnectStorageButton from "@/components/ConnectStorageButton";
import { TooltipProvider } from "@/components/ui/tooltip";

const FIRST_EMAIL = "first@example.test"; // pii-ok -- reserved placeholder domain
const SECOND_EMAIL = "second@example.test"; // pii-ok -- reserved placeholder domain

/**
 * Every cloud drive tile takes the same path: workspace.cloudDrive.connect for
 * this project, then the folder picker, the account choice, or the project's
 * setup chat. No tile opens a consent popup and none is gated on the server
 * holding a provider app.
 */
const TILES = [
  { provider: "gdrive", label: "Google Drive", description: "Drive read/write access for folder sync" },
  { provider: "dropbox", label: "Dropbox", description: "Folder sync through your own Dropbox app" },
  { provider: "onedrive", label: "OneDrive", description: "OneDrive and SharePoint, through your own Microsoft app" },
  { provider: "box", label: "Box", description: "Folder sync through your own Box app" },
] as const;

function remoteFor(provider: string, label: string) {
  return {
    id: `remote-${provider}`,
    remoteName: `${provider}-global-1`,
    provider,
    label: `${label} (${FIRST_EMAIL})`,
    createdAt: "2026-10-24T00:00:00.000Z",
  };
}

async function chooseTile(label: string, description: string): Promise<void> {
  await waitFor(() => expect(state.listWorkspaceProviders).toHaveBeenCalled());
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Connect storage" }));
  });
  const tile = await screen.findByText(`Connect to ${label}`);
  expect(screen.getByText(description)).toBeTruthy();
  expect(screen.queryByText("Not set up on this server")).toBeNull();
  await act(async () => {
    fireEvent.click(tile);
    await Promise.resolve();
  });
}

describe.each(TILES)("ConnectStorageButton $label tile", ({ provider, label, description }) => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.project.enabled = true;
    state.project.allProjects = false;
    state.project.ready = true;
    state.project.lastProjectId = "project-a";
    state.project.scopeProjectId = "project-a";
    state.project.requireProjectId.mockImplementation(() => state.project.scopeProjectId ?? null);
    // What a runtime from before this change said about a server with no
    // provider app. The tile must not care.
    state.listWorkspaceProviders.mockResolvedValue([
      { provider, displayName: label, configured: false, kind: "oauth" },
    ]);
    vi.spyOn(window, "open").mockImplementation(state.open);
  });

  afterEach(() => {
    document.body.style.overflow = "";
    vi.restoreAllMocks();
  });

  it("opens the project's setup chat when the drive is not connected", async () => {
    state.connectCloudDrive.mockResolvedValue({
      status: "setup_required",
      reason: "missing_connection",
      sessionKey: "agent:main:aa:11111111-1111-4111-8111-111111111111",
    });

    render(<ConnectStorageButton />);
    await chooseTile(label, description);

    await waitFor(() => {
      expect(state.connectCloudDrive).toHaveBeenCalledWith({ provider, projectId: "project-a", onPage: true });
    });
    expect(state.navigate).toHaveBeenCalledWith("/chat/agent/main/aa/11111111-1111-4111-8111-111111111111");
    expect(state.open).not.toHaveBeenCalled();
  });

  it("sends a person with nothing connected to the Connections page, to come back here", async () => {
    state.connectCloudDrive.mockResolvedValue({ status: "connect_on_page", adapter: "the-adapter" });

    render(<ConnectStorageButton />);
    await chooseTile(label, description);

    await waitFor(() => {
      expect(state.navigate).toHaveBeenCalledWith(
        expect.stringMatching(/^\/admin\/connections\?connect=the-adapter&back=%2F/u),
      );
    });
  });

  it("hands a connected remote straight to the folder picker", async () => {
    const remote = remoteFor(provider, label);
    state.connectCloudDrive.mockResolvedValue({ status: "connected", remote });
    const onRemoteConnected = vi.fn();

    render(<ConnectStorageButton onRemoteConnected={onRemoteConnected} />);
    await chooseTile(label, description);

    await waitFor(() => expect(onRemoteConnected).toHaveBeenCalledWith(remote));
    expect(state.toast.success).toHaveBeenCalledWith(`Connected ${label}.`);
    expect(state.listRemotes).not.toHaveBeenCalled();
  });

  it("asks which account to use when several are connected, then resubmits with it", async () => {
    state.connectCloudDrive
      .mockResolvedValueOnce({
        status: "choose_account",
        accounts: [
          { connectionId: "connection-a", accountEmail: FIRST_EMAIL },
          { connectionId: "connection-b", accountEmail: SECOND_EMAIL },
        ],
      })
      .mockResolvedValueOnce({ status: "connected", remote: remoteFor(provider, label) });

    render(<ConnectStorageButton />);
    await chooseTile(label, description);
    expect(await screen.findByText(`Choose ${label} account`)).toBeTruthy();
    const secondAccount = await screen.findByRole("button", { name: /second@example\.test/u });
    await act(async () => {
      fireEvent.click(secondAccount);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(state.connectCloudDrive).toHaveBeenLastCalledWith({
        provider,
        projectId: "project-a",
        connectionId: "connection-b",
        onPage: true,
      });
    });
  });

  it("shows the runtime's message when the drive cannot be checked", async () => {
    state.connectCloudDrive.mockResolvedValue({
      status: "error",
      reason: "temporarily_unavailable",
      message: `${label} could not be checked just now. Try again shortly.`,
    });

    render(<ConnectStorageButton />);
    await chooseTile(label, description);

    await waitFor(() =>
      expect(state.toast.error).toHaveBeenCalledWith(`${label} could not be checked just now. Try again shortly.`),
    );
    expect(state.navigate).not.toHaveBeenCalled();
  });
});

describe("ConnectStorageButton outside a single project", () => {
  it("disables connection in All projects with the project-action reason", async () => {
    vi.clearAllMocks();
    state.listWorkspaceProviders.mockResolvedValue([]);
    state.project.allProjects = true;
    state.project.scopeProjectId = undefined;
    state.project.requireProjectId.mockImplementation(() => null);
    render(
      <TooltipProvider delayDuration={0}>
        <ConnectStorageButton />
      </TooltipProvider>,
    );

    const button = screen.getByRole("button", { name: "Connect storage" });
    expect(button).toBeDisabled();
    fireEvent.focus(button.parentElement!);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Pick a single project first");
    fireEvent.click(button);
    expect(state.connectCloudDrive).not.toHaveBeenCalled();
  });
});
