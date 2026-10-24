import { describe, expect, it, vi } from "vitest";
import type { CloudDriveReadiness } from "../connections/types.js";
import { createWorkspaceCloudConnectTool } from "./cloud-tools.js";

const CONTEXT = { agentId: "main", sessionKey: "agent:main:chat-1", projectId: "project-a" };

function tool(readiness: CloudDriveReadiness, context: Record<string, unknown> = CONTEXT, running = true) {
  const cloudDriveReadiness = vi.fn(async () => readiness);
  const connectRemote = vi.fn(() => ({
    id: "remote-1",
    remoteName: "box-global-1",
    provider: "box" as const,
    label: "Box (a@example.com)",
    createdAt: "now",
  }));
  const instance = createWorkspaceCloudConnectTool(context, {
    getRuntime: () => ({ cloudDriveReadiness }),
    connectRemote,
    rcloneStatus: async () => ({ running }),
  });
  return { instance, cloudDriveReadiness, connectRemote };
}

function payload(result: unknown): Record<string, unknown> {
  const content = (result as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? "{}";
  return JSON.parse(content) as Record<string, unknown>;
}

describe("workspace_cloud_connect", () => {
  it("connects a ready drive in this chat's project with the chat's own caller", async () => {
    const { instance, cloudDriveReadiness, connectRemote } = tool({
      status: "ready",
      connectionId: "vault-1",
      accountEmail: "a@example.com",
      remoteOptions: {},
    });
    const result = payload(await instance.execute("call-1", { provider: "box" }));
    expect(result).toMatchObject({ status: "connected", remoteId: "remote-1" });
    expect(cloudDriveReadiness).toHaveBeenCalledWith({
      provider: "box",
      caller: { sessionKey: "agent:main:chat-1", agentId: "main", projectId: "project-a" },
    });
    expect(connectRemote).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "box", connectionId: "vault-1", projectId: "project-a" }),
    );
  });

  it("asks for the account when several are connected", async () => {
    const { instance } = tool({ status: "choose_account", accounts: [{ connectionId: "a" }, { connectionId: "b" }] });
    expect(payload(await instance.execute("call-1", { provider: "dropbox" }))).toMatchObject({
      status: "choose_account",
      accounts: [{ connectionId: "a" }, { connectionId: "b" }],
    });
  });

  it("names the setup skill instead of a consent link when the drive is not connected", async () => {
    const { instance, connectRemote } = tool({ status: "missing_connection" });
    const result = payload(await instance.execute("call-1", { provider: "onedrive" }));
    expect(result).toMatchObject({ status: "setup_required", reason: "missing_connection" });
    expect(String(result.message)).toContain("cloud-drive-app-onedrive");
    expect(JSON.stringify(result)).not.toMatch(/https?:\/\//u);
    expect(connectRemote).not.toHaveBeenCalled();
  });

  it("answers the shared retry outcomes the tile gives: sync not running, provider not answering", async () => {
    const stopped = tool({ status: "ready", connectionId: "vault-1" }, CONTEXT, false);
    expect(payload(await stopped.instance.execute("call-1", { provider: "box" }))).toMatchObject({
      error: "sync_unavailable",
    });
    expect(stopped.connectRemote).not.toHaveBeenCalled();
    const { instance } = tool({ status: "temporarily_unavailable" });
    expect(payload(await instance.execute("call-1", { provider: "dropbox" }))).toMatchObject({
      error: "temporarily_unavailable",
      message: "Dropbox could not be checked just now. Try again shortly.",
    });
  });

  it("refuses outside a project and for an unknown provider", async () => {
    const outside = tool({ status: "ready", connectionId: "x" }, { agentId: "main" });
    expect(JSON.stringify(await outside.instance.execute("call-1", { provider: "box" }))).toContain("project_required");
    expect(outside.cloudDriveReadiness).not.toHaveBeenCalled();
    const { instance } = tool({ status: "ready" });
    expect(JSON.stringify(await instance.execute("call-1", { provider: "ftp" }))).toContain("unsupported_provider");
  });
});
