import { describe, expect, it, vi } from "vitest";
import {
  connectCloudDriveForWorkspace,
  type CloudDriveConnectDependencies,
} from "../../runtime/src/workspaces/cloud-drive-connect.js";
import {
  buildCloudDriveSetupSessionKey,
  googleDriveSetupInstruction,
} from "../../runtime/src/workspaces/cloud-drive-setup.js";

const DRIVE_USER_EMAIL = "drive-user@example.test"; // pii-ok -- reserved placeholder domain

// Google Drive through the coordinator every Workspaces drive tile shares.
const connectGoogleDriveForWorkspace = (
  input: { projectId: string; connectionId?: string },
  deps: CloudDriveConnectDependencies,
) => connectCloudDriveForWorkspace({ provider: "gdrive", ...input }, deps);
const buildGoogleDriveSetupSessionKey = (projectId: string) => buildCloudDriveSetupSessionKey("gdrive", projectId);

type DriveDeps = CloudDriveConnectDependencies;
type DriveReadinessResult = Awaited<ReturnType<DriveDeps["readiness"]>>;
type DriveDeliveryResult = Awaited<ReturnType<DriveDeps["deliver"]>>;

function dependencies(status: DriveReadinessResult["status"]) {
  return {
    readiness: vi.fn(async (): Promise<DriveReadinessResult> => ({ status })),
    rcloneStatus: vi.fn(async () => ({ running: true })),
    connectRemote: vi.fn(() => ({
      id: "remote-1",
      remoteName: "gdrive-logical",
      provider: "gdrive" as const,
      createdAt: "2026-07-20T00:00:00.000Z",
    })),
    ensureSession: vi.fn(async () => undefined),
    assignInitialSessionProject: vi.fn(),
    deliver: vi.fn(async (): Promise<DriveDeliveryResult> => ({ status: "queued" })),
  };
}

describe("Google Drive workspace connection coordinator", () => {
  it("creates the project setup chat before injecting one idempotent system turn", async () => {
    const deps = dependencies("missing_scope");
    const sessionKey = buildGoogleDriveSetupSessionKey("project-a");

    await expect(connectGoogleDriveForWorkspace({ projectId: "project-a" }, deps)).resolves.toEqual(
      {
        status: "setup_required",
        reason: "missing_scope",
        sessionKey: buildGoogleDriveSetupSessionKey("project-a"),
      },
    );
    expect(deps.ensureSession).toHaveBeenCalledWith(sessionKey);
    expect(deps.assignInitialSessionProject).toHaveBeenCalledWith(
      buildGoogleDriveSetupSessionKey("project-a"),
      "project-a",
    );
    expect(deps.assignInitialSessionProject.mock.invocationCallOrder[0]).toBeLessThan(
      deps.ensureSession.mock.invocationCallOrder[0],
    );
    expect(deps.ensureSession.mock.invocationCallOrder[0]).toBeLessThan(
      deps.deliver.mock.invocationCallOrder[0],
    );
    expect(deps.deliver).toHaveBeenCalledWith({
      sessionKey,
      idempotencyKey: [
        "workspace-google-drive-setup-v3",
        sessionKey.slice(-36),
        "missing_scope",
        "none",
      ].join(":"),
      input: {
        kind: "system",
        type: "connection-setup",
        text: googleDriveSetupInstruction(),
        severity: "info",
        rollupKey: "connection-setup:google-workspace:drive",
        modelContextLimit: 1,
        data: {
          adapter: "google-workspace",
          service: "drive",
          access: "readwrite",
          source: "workspace-add-drive",
          readiness: "missing_scope",
        },
      },
    });
  });

  it("creates the logical remote without injecting a chat when Drive is ready", async () => {
    const deps = dependencies("ready");
    deps.readiness.mockResolvedValue({
      status: "ready",
      connectionId: "vault-item-1",
      accountEmail: DRIVE_USER_EMAIL,
    });

    await expect(
      connectGoogleDriveForWorkspace({ projectId: "project-a" }, deps),
    ).resolves.toMatchObject({ status: "connected", remote: { id: "remote-1" } });
    expect(deps.connectRemote).toHaveBeenCalledWith({
      provider: "gdrive",
      connectionId: "vault-item-1",
      projectId: "project-a",
      accountEmail: DRIVE_USER_EMAIL,
    });
    expect(deps.ensureSession).not.toHaveBeenCalled();
    expect(deps.assignInitialSessionProject).not.toHaveBeenCalled();
    expect(deps.deliver).not.toHaveBeenCalled();
  });

  it("does not start setup for a transient check failure or dropped delivery", async () => {
    const transient = dependencies("temporarily_unavailable");
    await expect(
      connectGoogleDriveForWorkspace({ projectId: "project-a" }, transient),
    ).resolves.toMatchObject({ status: "error", reason: "temporarily_unavailable" });
    expect(transient.ensureSession).not.toHaveBeenCalled();
    expect(transient.deliver).not.toHaveBeenCalled();

    const dropped = dependencies("api_disabled");
    dropped.deliver.mockResolvedValue({ status: "dropped" });
    await expect(
      connectGoogleDriveForWorkspace({ projectId: "project-a" }, dropped),
    ).rejects.toThrow("could not be delivered");
  });

  it("does not enqueue setup when the gateway cannot create the target chat", async () => {
    const deps = dependencies("missing_connection");
    deps.ensureSession.mockRejectedValue(new Error("catalogue generation conflict"));

    await expect(
      connectGoogleDriveForWorkspace({ projectId: "project-a" }, deps),
    ).rejects.toThrow("catalogue generation conflict");
    expect(deps.assignInitialSessionProject).toHaveBeenCalledOnce();
    expect(deps.deliver).not.toHaveBeenCalled();
  });
});
