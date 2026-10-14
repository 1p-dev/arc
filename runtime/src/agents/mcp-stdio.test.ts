// buildAgentRuntimeBaseEnv forwards the whole environment minus platform
// credentials under the legacy-compatible profile, which is the deliberate
// compatibility runtime for installs that predate the vault. This suite asserts
// the strict allowlist, so it has to pin the profile: getVaultInstallationProfile
// reads the process env when no marker file exists, and the temp test home has
// none. Without this the suite silently measures legacy behaviour.
process.env.PLAYER_ONE_VAULT_INSTALLATION_PROFILE = "vault-native";

import path from "node:path";
import { describe, expect, it } from "vitest";
import { prepareStdioMcpServerLaunch, resolveStdioMcpServerSpawnEnv } from "./mcp-stdio.js";

describe("MCP child-process boundary", () => {
  it("projects only the clean base plus non-secret server variables", () => {
    const env = resolveStdioMcpServerSpawnEnv({
      platform: "linux",
      sourceEnv: {
        PATH: "/usr/bin",
        HOME: "/gateway",
        OPENAI_API_KEY: "provider-secret", // pragma: allowlist secret
        PLAYER_ONE_GATEWAY_TOKEN: "gateway-secret", // pragma: allowlist secret
        SIDECAR__ADMIN_TOKEN: "admin-secret", // pragma: allowlist secret
        PLAYER_ONE_AUTH_PROFILE: "profile-secret", // pragma: allowlist secret
        VAULT_CAPABILITY: "vault-secret", // pragma: allowlist secret
      },
      configuredEnv: {
        MCP_LOG_LEVEL: "debug",
      },
    });

    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/gateway",
      MCP_LOG_LEVEL: "debug",
    });
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.PLAYER_ONE_GATEWAY_TOKEN).toBeUndefined();
    expect(env.SIDECAR__ADMIN_TOKEN).toBeUndefined();
    expect(env.PLAYER_ONE_AUTH_PROFILE).toBeUndefined();
    expect(env.VAULT_CAPABILITY).toBeUndefined();
  });

  // The refusal names every blocked key and `mcp-stdio.ts` sorts them, so the
  // ORDER below is derived from the spellings: renaming the runtime token's
  // legacy spelling to EASY_GATEWAY_TOKEN (2cfc08147, "feat(env): flip the
  // read sites -- PLAYER_ONE_* is canonical, tool-applied") moved it from last to second and
  // left this regex pinning an order the guard can no longer produce. The tool
  // rewrote the identifier inside the literal; nothing told it that the literal
  // encoded a sort.
  it("rejects configured credentials instead of passing them to the child", () => {
    expect(() =>
      resolveStdioMcpServerSpawnEnv({
        configuredEnv: {
          PLAYER_ONE_GATEWAY_TOKEN: "gateway-secret", // pragma: allowlist secret
          AWS_ACCESS_KEY_ID: "access-key-id", // pragma: allowlist secret
          OAUTH_CLIENT_ID: "oauth-client-id", // pragma: allowlist secret
          GOOGLE_APPLICATION_CREDENTIALS: "/run/secrets/google.json",
        },
      }),
    ).toThrow(/AWS_ACCESS_KEY_ID, PLAYER_ONE_GATEWAY_TOKEN, GOOGLE_APPLICATION_CREDENTIALS, OAUTH_CLIENT_ID/u);
  });

  it("launches as the gateway user in the workspace and preserves exact argv", () => {
    const workspaceDir = path.resolve("/workspaces/alpha");

    const launch = prepareStdioMcpServerLaunch({
      config: {
        command: "node",
        args: ["server script.js", "--name='alpha'"],
        env: { MCP_MODE: "stdio" },
      },
      workspaceDir,
      agentId: "alpha",
      platform: "linux",
      sourceEnv: {
        PATH: "/usr/bin",
        PLAYER_ONE_GATEWAY_TOKEN: "gateway-secret", // pragma: allowlist secret
      },
    });

    // argv is exact: no shell, no quoting, no transport in front of it.
    expect(launch.command).toBe("node");
    expect(launch.args).toEqual(["server script.js", "--name='alpha'"]);
    expect(launch.cwd).toBe(workspaceDir);
    expect(launch.env).toEqual({ PATH: "/usr/bin", MCP_MODE: "stdio" });
    expect(launch.env.PLAYER_ONE_GATEWAY_TOKEN).toBeUndefined();
    // The identity is the gateway's own, so it is the process uid on Linux.
    const uid = process.getuid?.();
    if (uid && uid > 0) {
      expect(launch.runtimeIdentity).toBe(`uid:${uid}`);
      expect(launch.runtimeUid).toBe(uid);
    }
  });

  it("resolves a server's own working directory against the workspace", () => {
    const launch = prepareStdioMcpServerLaunch({
      config: { command: "mcp-server", args: ["--stdio"], cwd: "tools/mcp" },
      workspaceDir: "/workspaces/alpha",
      agentId: "alpha",
      platform: "linux",
      sourceEnv: { PATH: "/usr/bin" },
    });

    expect(launch.cwd).toBe(path.resolve("/workspaces/alpha", "tools/mcp"));
  });

  it("keeps ordinary execution working off Linux, with no identity to bind", () => {
    const launch = prepareStdioMcpServerLaunch({
      config: { command: "mcp-server", args: ["--stdio"] },
      workspaceDir: "/workspaces/alpha",
      agentId: "alpha",
      platform: "win32",
      sourceEnv: { PATH: "/usr/bin" },
    });

    expect(launch).toMatchObject({
      command: "mcp-server",
      args: ["--stdio"],
      env: { PATH: "/usr/bin" },
    });
    expect(launch.runtimeIdentity).toBeUndefined();
    expect(launch.runtimeUid).toBeUndefined();
  });
});
