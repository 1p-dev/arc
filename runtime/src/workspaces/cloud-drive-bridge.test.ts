import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceRemote } from "../orchestration/types.js";
import { resetCloudDriveBrokerForTests, resolveConnectionRemoteFs } from "./cloud-drive-bridge.js";
import { normalizeRemoteOptions } from "./cloud-drive-providers.js";
import { buildCloudDriveSetupSessionKey } from "./cloud-drive-setup.js";
import {
  configureWorkspaceConnectionRuntime,
  resetWorkspaceConnectionRuntimeForTests,
} from "./connection-runtime-store.js";
import { bisyncSessionName } from "./mounts.js";
import { buildRcloneBrokeredChildEnv } from "./rclone-connection-string.js";
import { redactRcloneSecrets } from "./rclone-redaction.js";

const ACCESS = "access-token-value"; // secret-scan-ok: fixture

function remote(provider: WorkspaceRemote["provider"], connectionOptions?: Record<string, string>): WorkspaceRemote {
  return {
    id: `${provider}-remote`,
    remoteName: `${provider}-global-1`,
    provider,
    connectionRefId: "vault-1",
    connectionProjectId: "project-a",
    ...(connectionOptions ? { connectionOptions } : {}),
    createdAt: "2026-10-24T00:00:00.000Z",
  };
}

function runtime() {
  const value = {
    cloudDriveAccessToken: vi.fn(async () => ({ accessToken: ACCESS, expiresAt: Date.now() + 3_600_000 })),
  };
  configureWorkspaceConnectionRuntime(value as never);
  return value;
}

afterEach(async () => {
  resetWorkspaceConnectionRuntimeForTests();
  await resetCloudDriveBrokerForTests();
});

/** Parse the `token='...'` value back out of a connection string, undoing the doubled quotes. */
function tokenOf(fs: string): Record<string, unknown> {
  const match = /token='((?:''|[^'])*)'/u.exec(fs);
  return JSON.parse((match?.[1] ?? "{}").replaceAll("''", "'")) as Record<string, unknown>;
}

describe("the memory-only bridge for Dropbox, OneDrive and Box", () => {
  it.each([
    ["box", undefined, ":box,"],
    ["dropbox", { root_namespace: "9004" }, ":dropbox,"],
    ["onedrive", { drive_id: "b!x_y-z", drive_type: "documentLibrary" }, ":onedrive,"],
  ] as const)(
    "hands %s a short-lived token and a broker lease, never the client or refresh token",
    async (provider, options, prefix) => {
      const rt = runtime();
      const resolved = await resolveConnectionRemoteFs(remote(provider, options), "Team/Docs", { operationId: "op-1" });
      expect(rt.cloudDriveAccessToken).toHaveBeenCalledWith({
        provider,
        connectionId: "vault-1",
        caller: {
          sessionKey: buildCloudDriveSetupSessionKey(provider, "project-a"),
          agentId: "main",
          projectId: "project-a",
        },
      });
      expect(resolved.memoryOnlyConfig).toBe(true);
      expect(resolved.keepLowLevelRetries).toBe(true);
      expect(resolved.fs.startsWith(prefix)).toBe(true);
      expect(resolved.fs.endsWith(":Team/Docs")).toBe(true);
      expect(resolved.fs).toContain("token_url='http://127.0.0.1:");
      expect(resolved.fs).toContain("client_secret='player-one-broker'"); // secret-scan-ok: fixture
      for (const [key, value] of Object.entries(options ?? {})) {
        expect(resolved.fs).toContain(`${key}='${value}'`);
      }
      const token = tokenOf(resolved.fs); // secret-scan-ok: fixture
      expect(token.access_token).toBe(ACCESS);
      expect(typeof token.refresh_token).toBe("string");
      expect(resolved.childFs).toBe(resolved.sessionFs);
      expect(resolved.childFs).not.toContain(ACCESS);
      expect(resolved.childFs).not.toContain(String(token.refresh_token));
      const backendUpper = resolved.sessionFs.slice(1, resolved.sessionFs.indexOf(":", 1)).toUpperCase();
      expect(resolved.childEnv?.[`RCLONE_${backendUpper}_CLIENT_ID`]).toBe("player-one-broker");
      expect(resolved.childEnv?.[`RCLONE_${backendUpper}_TOKEN_URL`]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//u);
      expect(JSON.parse(resolved.childEnv?.[`RCLONE_${backendUpper}_TOKEN`] ?? "{}")).toMatchObject({
        access_token: ACCESS,
        refresh_token: token.refresh_token,
        token_type: "Bearer",
      });
      for (const [key, value] of Object.entries(options ?? {})) {
        expect(resolved.childEnv?.[`RCLONE_${backendUpper}_${key.toUpperCase()}`]).toBe(value);
      }
      expect(resolved.redactions).toEqual(expect.arrayContaining([ACCESS, token.refresh_token]));
      resolved.release();
      resolved.release();
    },
  );

  it("strips the connection string, the token and the lease from anything rclone says", async () => {
    runtime();
    const resolved = await resolveConnectionRemoteFs(
      remote("onedrive", { drive_id: "b!1", drive_type: "business" }),
      "A",
    );
    const lease = String(tokenOf(resolved.fs).refresh_token);
    const message = `Failed to create file system for "${resolved.fs}": token ${ACCESS} lease ${lease}`;
    const redacted = redactRcloneSecrets(message, resolved.redactions);
    expect(redacted).toContain("<onedrive-connection>:A");
    expect(redacted).not.toContain(ACCESS);
    expect(redacted).not.toContain(lease);
    // A connection string the caller did not list is caught by its shape.
    expect(redactRcloneSecrets(`bad remote ${resolved.fs}`)).toBe("bad remote <onedrive-connection>:A");
    resolved.release();
  });

  it("refuses options outside the provider's allow-list before any credential is fetched", async () => {
    const rt = runtime();
    const hostile: Array<Record<string, string>> = [
      { token_url: "http://attacker.example/token" },
      { drive_id: "x',client_secret='y" },
      { drive_type: "personalish" },
      { unreadable: "true" },
    ];
    for (const options of hostile) {
      await expect(resolveConnectionRemoteFs(remote("onedrive", options), "")).rejects.toThrow(
        "remote_options_invalid",
      );
    }
    await expect(resolveConnectionRemoteFs(remote("box", { root_namespace: "1" }), "")).rejects.toThrow(
      "remote_options_invalid",
    );
    expect(rt.cloudDriveAccessToken).not.toHaveBeenCalled();
    expect(normalizeRemoteOptions("dropbox", { root_namespace: "12" })).toEqual({ root_namespace: "12" });
  });

  // rclone names a bisync pair after each side's Fs: `:<backend>{hash}:<path>`
  // for a connection string, with the `{hash}` (the parameters) dropped.
  it.each([
    ["gdrive", ":drive{AbC12}:Team/Docs"],
    ["dropbox", ":dropbox{AbC12}:Team/Docs"],
    ["onedrive", ":onedrive{AbC12}:Team/Docs"],
    ["box", ":box{AbC12}:Team/Docs"],
  ] as const)(
    "names the %s bisync session as rclone does, without the connection parameters",
    async (provider, rcloneFs) => {
      runtime();
      const resolved = await resolveConnectionRemoteFs(remote(provider), "/Team/Docs/");
      const session = bisyncSessionName("/data/ws/Docs", resolved.sessionFs);
      expect(session).toBe(bisyncSessionName("/data/ws/Docs", rcloneFs));
      expect(session).not.toMatch(/client|token|127\.0\.0\.1|player-one-broker|access-token/u);
      // The same pair keeps its name across operations, whatever token or broker port each one gets.
      const again = await resolveConnectionRemoteFs(remote(provider), "Team/Docs");
      expect(again.fs).not.toBe(resolved.fs);
      expect(bisyncSessionName("/data/ws/Docs", again.sessionFs)).toBe(session);
      resolved.release();
      again.release();
    },
  );

  it("refuses reserved broker credential option keys in buildRcloneBrokeredChildEnv", () => {
    for (const reservedKey of ["token_url", "client_id", "client_secret", "token"]) {
      expect(() =>
        buildRcloneBrokeredChildEnv({
          backend: "onedrive",
          accessToken: ACCESS,
          expiresAt: Date.now() + 3_600_000,
          lease: "lease-1",
          tokenUrl: "http://127.0.0.1:43210/token",
          options: { [reservedKey]: "attacker-value" },
        }),
      ).toThrow(/reserved/);
    }
  });

  it("resolves a named remote (WebDAV, S3, SFTP) with no credential and no lease", async () => {
    const rt = runtime();
    const resolved = await resolveConnectionRemoteFs(
      { id: "r", remoteName: "webdav-global-1", provider: "webdav", createdAt: "now" },
      "/a/b/",
    );
    expect(resolved).toMatchObject({
      fs: "webdav-global-1:a/b",
      sessionFs: "webdav-global-1:a/b",
      memoryOnlyConfig: false,
      redactions: [],
    });
    expect(rt.cloudDriveAccessToken).not.toHaveBeenCalled();
  });
});
