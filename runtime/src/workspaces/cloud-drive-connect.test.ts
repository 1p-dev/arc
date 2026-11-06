import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { CloudDriveReadiness } from "../connections/types.js";
import type { OAuthProvider } from "../orchestration/types.js";
import { connectCloudDriveForWorkspace, type CloudDriveConnectDependencies } from "./cloud-drive-connect.js";
import { buildCloudDriveSetupSessionKey, cloudDriveSetupInstruction } from "./cloud-drive-setup.js";

/** Google Drive's setup chat, key and text as they were before the other drives joined: delivered chats must not move. */
const GOOGLE_INSTRUCTION =
  "The operator chose Add Google Drive in Workspaces. The Google Drive tile explained that folder sync uses Drive read/write access, so this click explicitly selected Drive and read/write. Load the google-workspace skill and its Drive guidance. Set up this Player One instance's Google Workspace connection for Google Drive with read/write access. Ask whether they are a Google Workspace or Cloud administrator and whether this is for one Player One instance or several, but do not ask them to choose the service or access level again unless they want to change it. Check the existing connection first and expand it when possible. Guide the operator through enabling the Google Drive API and the tenant-owned OAuth flow with direct links and simple directions; ask for a screenshot if Google Cloud is unclear. Verify the result with a small Drive read, then tell the operator to return to Workspaces and click Add Google Drive again.";

function legacyGoogleSessionKey(projectId: string): string {
  const hex = createHash("sha256").update(`google-drive\0${projectId}`).digest("hex").slice(0, 32);
  return `agent:main:aa:${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function deps(readiness: CloudDriveReadiness, delivered: "queued" | "dropped" = "queued") {
  const order: string[] = [];
  const remote = { id: "remote-1", remoteName: "x", provider: "box" as const, createdAt: "now" };
  const dependencies = {
    readiness: vi.fn(async () => readiness),
    rcloneStatus: vi.fn(async () => ({ running: true })),
    connectRemote: vi.fn(() => remote),
    ensureSession: vi.fn(async () => {
      order.push("ensure");
    }),
    assignInitialSessionProject: vi.fn(async () => {
      order.push("assign");
    }),
    deliver: vi.fn(async () => {
      order.push("deliver");
      return { status: delivered };
    }),
  } satisfies CloudDriveConnectDependencies;
  return { dependencies, order, remote };
}

describe("connectCloudDriveForWorkspace", () => {
  it("connects a logical remote with the drive's non-secret options when ready", async () => {
    const { dependencies, remote } = deps({
      status: "ready",
      connectionId: "vault-1",
      accountEmail: "a@example.com",
      remoteOptions: { drive_id: "b!1", drive_type: "business" },
    });
    await expect(
      connectCloudDriveForWorkspace({ provider: "onedrive", projectId: "project-a" }, dependencies),
    ).resolves.toEqual({ status: "connected", remote });
    expect(dependencies.connectRemote).toHaveBeenCalledWith({
      provider: "onedrive",
      connectionId: "vault-1",
      projectId: "project-a",
      accountEmail: "a@example.com",
      options: { drive_id: "b!1", drive_type: "business" },
    });
    expect(dependencies.readiness).toHaveBeenCalledWith({
      provider: "onedrive",
      caller: {
        sessionKey: buildCloudDriveSetupSessionKey("onedrive", "project-a"),
        agentId: "main",
        projectId: "project-a",
      },
    });
    expect(dependencies.deliver).not.toHaveBeenCalled();
  });

  it("asks which account when several are connected, and passes the choice back", async () => {
    const { dependencies } = deps({
      status: "choose_account",
      accounts: [{ connectionId: "a" }, { connectionId: "b" }],
    });
    await expect(
      connectCloudDriveForWorkspace({ provider: "dropbox", projectId: "project-a" }, dependencies),
    ).resolves.toEqual({ status: "choose_account", accounts: [{ connectionId: "a" }, { connectionId: "b" }] });
    await connectCloudDriveForWorkspace(
      { provider: "dropbox", projectId: "project-a", connectionId: " b " },
      dependencies,
    );
    expect(dependencies.readiness).toHaveBeenLastCalledWith(expect.objectContaining({ connectionId: "b" }));
  });

  it.each(["dropbox", "onedrive", "box"] as const)(
    "hands %s setup to the project's own setup chat: assign, ensure, then one delivery",
    async (provider) => {
      const { dependencies, order } = deps({ status: "missing_connection" });
      const result = await connectCloudDriveForWorkspace({ provider, projectId: "project-a" }, dependencies);
      const sessionKey = buildCloudDriveSetupSessionKey(provider, "project-a");
      expect(result).toEqual({ status: "setup_required", reason: "missing_connection", sessionKey });
      expect(order).toEqual(["assign", "ensure", "deliver"]);
      expect(dependencies.deliver).toHaveBeenCalledWith({
        sessionKey,
        idempotencyKey: `workspace-cloud-drive-setup-v1:${provider}:${sessionKey.slice(-36)}:missing_connection:none`,
        input: {
          kind: "system",
          type: "connection-setup",
          text: cloudDriveSetupInstruction(provider),
          severity: "info",
          rollupKey: `connection-setup:${provider}:drive`,
          modelContextLimit: 1,
          data: {
            adapter: provider,
            provider,
            access: "readwrite",
            source: "workspace-add-cloud-drive",
            readiness: "missing_connection",
          },
        },
      });
      const text = cloudDriveSetupInstruction(provider);
      expect(text).toContain(`cloud-drive-app-${provider}`);
      expect(text).not.toMatch(/project-a|https?:\/\//u);
    },
  );

  it("keeps Google Drive's setup chat, idempotency key and instruction byte for byte", async () => {
    const { dependencies } = deps({ status: "missing_scope", connectionId: "vault-g" });
    const result = await connectCloudDriveForWorkspace({ provider: "gdrive", projectId: "project-a" }, dependencies);
    const sessionKey = legacyGoogleSessionKey("project-a");
    expect(result).toEqual({ status: "setup_required", reason: "missing_scope", sessionKey });
    expect(dependencies.deliver).toHaveBeenCalledWith({
      sessionKey,
      idempotencyKey: `workspace-google-drive-setup-v3:${sessionKey.slice(-36)}:missing_scope:vault-g`,
      input: {
        kind: "system",
        type: "connection-setup",
        text: GOOGLE_INSTRUCTION,
        severity: "info",
        rollupKey: "connection-setup:google-workspace:drive",
        modelContextLimit: 1,
        data: {
          adapter: "google-workspace",
          service: "drive",
          access: "readwrite",
          source: "workspace-add-drive",
          readiness: "missing_scope",
          connectionId: "vault-g",
        },
      },
    });
  });

  it("sends the picker to the Connections page when nothing is connected, opening no chat", async () => {
    const { dependencies, order } = deps({ status: "missing_connection" } as CloudDriveReadiness);
    await expect(
      connectCloudDriveForWorkspace({ provider: "gdrive", projectId: "project-a", onPage: true }, dependencies),
    ).resolves.toEqual({ status: "connect_on_page", adapter: "google-workspace" });
    expect(order).toEqual([]);
    expect(dependencies.deliver).not.toHaveBeenCalled();
  });

  it("keeps the chat for what the page cannot settle, such as a connection missing Drive", async () => {
    const { dependencies } = deps({ status: "missing_scope" } as unknown as CloudDriveReadiness);
    await expect(
      connectCloudDriveForWorkspace({ provider: "gdrive", projectId: "project-a", onPage: true }, dependencies),
    ).resolves.toMatchObject({ status: "setup_required" });
  });

  it("gives every drive its own stable setup chat per project", () => {
    const providers: OAuthProvider[] = ["gdrive", "dropbox", "onedrive", "box"];
    const keys = providers.map((provider) => buildCloudDriveSetupSessionKey(provider, "project-a"));
    expect(new Set(keys).size).toBe(4);
    expect(keys.every((key) => /^agent:main:aa:[0-9a-f-]{36}$/u.test(key))).toBe(true);
    expect(buildCloudDriveSetupSessionKey("box", " project-a ")).toBe(keys[3]);
    expect(() => buildCloudDriveSetupSessionKey("box", " ")).toThrow("project_id_required");
  });

  it("throws when the setup turn is dropped, and reports an unreachable provider as a retry", async () => {
    const dropped = deps({ status: "reconnect_required", connectionId: "vault-1" }, "dropped");
    await expect(
      connectCloudDriveForWorkspace({ provider: "box", projectId: "project-a" }, dropped.dependencies),
    ).rejects.toThrow("Box setup could not be delivered to the setup chat");
    const unreachable = deps({ status: "temporarily_unavailable" });
    await expect(
      connectCloudDriveForWorkspace({ provider: "box", projectId: "project-a" }, unreachable.dependencies),
    ).resolves.toMatchObject({ status: "error", reason: "temporarily_unavailable" });
  });

  it("refuses to connect while the sync engine is down", async () => {
    const { dependencies } = deps({ status: "ready", connectionId: "vault-1" });
    dependencies.rcloneStatus.mockResolvedValue({ running: false });
    await expect(
      connectCloudDriveForWorkspace({ provider: "box", projectId: "project-a" }, dependencies),
    ).resolves.toMatchObject({ status: "error", reason: "sync_unavailable" });
    expect(dependencies.connectRemote).not.toHaveBeenCalled();
  });
});
