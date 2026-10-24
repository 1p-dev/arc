import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import { resolveConnectionRemoteFs } from "./cloud-drive-bridge.js";
import { buildCloudDriveSetupSessionKey } from "./cloud-drive-setup.js";
import {
  configureWorkspaceConnectionRuntime,
  resetWorkspaceConnectionRuntimeForTests,
} from "./connection-runtime-store.js";

/**
 * The connections runtime candidates are ONE store per process, across the
 * plugin loader's second graph.
 *
 * The registration and the read are on opposite sides of the seam: the gateway
 * hands its connections runtime to `configureWorkspaceConnectionRuntime` at
 * boot and from the Workspaces connect handler, and the sync path asks
 * `resolveConnectionRemoteFs` for a memory-only rclone command later, from
 * whichever graph is running it. Two stores would leave the reader with no
 * candidates and every connection-backed sync would fail with "The connections
 * runtime is unavailable" -- the same shape as the hook-only-evaluation fault
 * the store was made process-wide for in the first place.
 */

type StoreModule = typeof import("./connection-runtime-store.js");
type BridgeModule = typeof import("./cloud-drive-bridge.js");

const REMOTE = {
  id: "remote-1",
  remoteName: "gdrive-global-logical",
  provider: "gdrive" as const,
  connectionRefId: "vault-item-1",
  connectionProjectId: "project-a",
  createdAt: "2026-08-29T00:00:00.000Z",
};

function runtimeStub() {
  return {
    googleWorkspaceDriveCredentials: vi.fn(async () => ({
      connectionId: "vault-item-1",
      accountEmail: "drive@example.com",
      clientId: "client.apps.googleusercontent.com", // secret-scan-ok: fixture
      clientSecret: "client-secret", // secret-scan-ok: fixture
      refreshToken: "refresh-token", // secret-scan-ok: fixture
      accessToken: "access-token", // secret-scan-ok: fixture
      accessTokenExpiresAt: Date.now() + 3_600_000,
    })),
    cloudDriveAccessToken: vi.fn(),
  };
}

let pluginGraphStore: StoreModule;
let pluginGraphBridge: BridgeModule;

beforeAll(async () => {
  const modulePath = fileURLToPath(import.meta.url);
  const aliasMap = buildPluginLoaderAliasMap(modulePath);
  expect(aliasMap["player-one/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/config-runtime\.ts$/,
  );
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  // The second evaluation any transitive plugin-graph import gets.
  pluginGraphStore = (await jiti.import(
    path.join(path.dirname(modulePath), "connection-runtime-store.ts"),
  )) as StoreModule;
  pluginGraphBridge = (await jiti.import(path.join(path.dirname(modulePath), "cloud-drive-bridge.ts"))) as BridgeModule;
});

afterEach(() => {
  resetWorkspaceConnectionRuntimeForTests();
});

describe("the connections runtime store is one across the plugin loader's second graph", () => {
  it("is a genuinely separate module evaluation", () => {
    expect(pluginGraphStore.configureWorkspaceConnectionRuntime).not.toBe(configureWorkspaceConnectionRuntime);
    expect(pluginGraphBridge.resolveConnectionRemoteFs).not.toBe(resolveConnectionRemoteFs);
  });

  it("reads a runtime the plugin graph registered", async () => {
    const runtime = runtimeStub();
    pluginGraphStore.configureWorkspaceConnectionRuntime(runtime as never);

    const resolved = await resolveConnectionRemoteFs(REMOTE, "Folder A");

    expect(runtime.googleWorkspaceDriveCredentials).toHaveBeenCalledWith({
      connectionId: "vault-item-1",
      caller: {
        sessionKey: buildCloudDriveSetupSessionKey("gdrive", "project-a"),
        agentId: "main",
        projectId: "project-a",
      },
    });
    expect(resolved.fs).toMatch(/^:drive,.*:Folder A$/u);
    expect(resolved.memoryOnlyConfig).toBe(true);
  });

  it("lets the plugin graph read a runtime the gateway registered", async () => {
    const runtime = runtimeStub();
    configureWorkspaceConnectionRuntime(runtime as never);

    const resolved = await pluginGraphBridge.resolveConnectionRemoteFs(REMOTE, "Folder B");

    expect(runtime.googleWorkspaceDriveCredentials).toHaveBeenCalledTimes(1);
    expect(resolved.fs).toMatch(/^:drive,.*:Folder B$/u);
  });

  it("shares the reset, so a cleared store is cleared for both", async () => {
    configureWorkspaceConnectionRuntime(runtimeStub() as never);
    resetWorkspaceConnectionRuntimeForTests();

    await expect(pluginGraphBridge.resolveConnectionRemoteFs(REMOTE, "Folder C")).rejects.toThrow(
      "The connections runtime is unavailable",
    );
  });
});
