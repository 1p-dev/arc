// buildAgentRuntimeBaseEnv forwards the whole environment minus platform
// credentials under the legacy-compatible profile, which is the deliberate
// compatibility runtime for installs that predate the vault. This suite asserts
// the strict allowlist, so it has to pin the profile: getVaultInstallationProfile
// reads the process env when no marker file exists, and the temp test home has
// none. Without this the suite silently measures legacy behaviour.
process.env.EASY_VAULT_INSTALLATION_PROFILE = "vault-native";

import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { prepareAgentExecRuntime } from "../infra/exec-runtime.js";
import { prepareStdioMcpServerLaunch, resolveStdioMcpServerSpawnEnv } from "./mcp-stdio.js";

describe("MCP child-process boundary", () => {
  it("projects only the clean base plus non-secret server variables", () => {
    const env = resolveStdioMcpServerSpawnEnv({
      platform: "linux",
      sourceEnv: {
        PATH: "/usr/bin",
        HOME: "/gateway",
        OPENAI_API_KEY: "provider-secret", // pragma: allowlist secret
        EASY_GATEWAY_TOKEN: "gateway-secret", // pragma: allowlist secret
        SIDECAR__ADMIN_TOKEN: "admin-secret", // pragma: allowlist secret
        OPENCLAW_AUTH_PROFILE: "profile-secret", // pragma: allowlist secret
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
    expect(env.EASY_GATEWAY_TOKEN).toBeUndefined();
    expect(env.SIDECAR__ADMIN_TOKEN).toBeUndefined();
    expect(env.OPENCLAW_AUTH_PROFILE).toBeUndefined();
    expect(env.VAULT_CAPABILITY).toBeUndefined();
  });

  // The refusal names every blocked key and `mcp-stdio.ts` sorts them, so the
  // ORDER below is derived from the spellings: renaming the runtime token's
  // legacy spelling to EASY_GATEWAY_TOKEN (2cfc08147, "feat(env): flip the
  // read sites -- EASY_* is canonical, tool-applied") moved it from last to second and
  // left this regex pinning an order the guard can no longer produce. The tool
  // rewrote the identifier inside the literal; nothing told it that the literal
  // encoded a sort.
  it("rejects configured credentials instead of passing them to the child", () => {
    expect(() =>
      resolveStdioMcpServerSpawnEnv({
        configuredEnv: {
          EASY_GATEWAY_TOKEN: "gateway-secret", // pragma: allowlist secret
          AWS_ACCESS_KEY_ID: "access-key-id", // pragma: allowlist secret
          OAUTH_CLIENT_ID: "oauth-client-id", // pragma: allowlist secret
          GOOGLE_APPLICATION_CREDENTIALS: "/run/secrets/google.json",
        },
      }),
    ).toThrow(
      /AWS_ACCESS_KEY_ID, EASY_GATEWAY_TOKEN, GOOGLE_APPLICATION_CREDENTIALS, OAUTH_CLIENT_ID/u,
    );
  });

  it("launches through the session agent principal and preserves exact argv", async () => {
    const workspaceDir = path.resolve("/workspaces/alpha");
    const prepareRuntime = vi.fn(async (input: Parameters<typeof prepareAgentExecRuntime>[0]) => ({
      mode: "isolated" as const,
      identityStatus: "isolated" as const,
      command: input.command,
      execCommand: "exec ssh",
      workdir: input.workdir,
      transportEnv: input.env,
      env: {
        ...input.env,
        HOME: "/data/agent-runtime/alpha",
        USER: "easy_alpha",
      },
      usePty: false,
      runtimeIdentity: "runtime:alpha",
      transportArgv: ["ssh", "easy_alpha@127.0.0.1", "remote-command"],
      principal: {
        agentId: "alpha",
        principalKey: "agent-alpha",
        username: "easy_alpha",
        uid: 23001,
        gid: 23001,
        homeDir: "/data/agent-runtime/alpha",
        shell: "/bin/sh",
        runtimeIdentity: "runtime:alpha",
        identityFile: "/run/easy/alpha.key",
      },
      envFile: {
        path: "/run/easy/exec-env-alpha/env.sh",
        directory: "/run/easy/exec-env-alpha",
        cleanup: async () => {},
      },
    }));

    const launch = await prepareStdioMcpServerLaunch({
      config: {
        command: "node",
        args: ["server script.js", "--name='alpha'"],
        env: { MCP_MODE: "stdio" },
      },
      workspaceDir,
      agentId: "alpha",
      sourceEnv: {
        PATH: "/usr/bin",
        EASY_GATEWAY_TOKEN: "gateway-secret", // pragma: allowlist secret
      },
      prepareRuntime: prepareRuntime as typeof prepareAgentExecRuntime,
    });

    expect(prepareRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "alpha",
        command: `'node' 'server script.js' '--name='"'"'alpha'"'"''`,
        workdir: workspaceDir,
        workspaceRoot: workspaceDir,
        env: { PATH: "/usr/bin", MCP_MODE: "stdio" },
        usePty: false,
      }),
    );
    expect(launch).toMatchObject({
      command: "ssh",
      args: ["easy_alpha@127.0.0.1", "remote-command"],
      identityStatus: "isolated",
      runtimeIdentity: "runtime:alpha",
      runtimeUid: 23001,
    });
    expect(launch.env.EASY_GATEWAY_TOKEN).toBeUndefined();
  });

  it("keeps non-secret execution working when isolation is unavailable", async () => {
    const prepareRuntime = vi.fn(async (input: Parameters<typeof prepareAgentExecRuntime>[0]) => ({
      mode: "direct" as const,
      identityStatus: "unavailable" as const,
      identityReason: "provisioner offline",
      command: input.command,
      execCommand: input.command,
      workdir: input.workdir,
      transportEnv: input.env,
      env: input.env,
      usePty: false,
      runtimeIdentity: undefined,
    }));

    const launch = await prepareStdioMcpServerLaunch({
      config: { command: "mcp-server", args: ["--stdio"] },
      workspaceDir: "/workspaces/alpha",
      agentId: "alpha",
      platform: "win32",
      sourceEnv: { PATH: "/usr/bin" },
      prepareRuntime: prepareRuntime as typeof prepareAgentExecRuntime,
    });

    expect(launch).toMatchObject({
      command: "mcp-server",
      args: ["--stdio"],
      env: { PATH: "/usr/bin" },
      identityStatus: "unavailable",
      identityReason: "provisioner offline",
    });
  });

  it("fails closed on Linux when identity isolation is unavailable", async () => {
    const prepareRuntime = vi.fn(async (input: Parameters<typeof prepareAgentExecRuntime>[0]) => ({
      mode: "direct" as const,
      identityStatus: "unavailable" as const,
      identityReason: "provisioner offline",
      command: input.command,
      execCommand: input.command,
      workdir: input.workdir,
      transportEnv: input.env,
      env: input.env,
      usePty: false,
      runtimeIdentity: undefined,
    }));

    await expect(
      prepareStdioMcpServerLaunch({
        config: { command: "mcp-server", args: ["--stdio"] },
        workspaceDir: "/workspaces/alpha",
        agentId: "alpha",
        platform: "linux",
        sourceEnv: { PATH: "/usr/bin" },
        prepareRuntime: prepareRuntime as typeof prepareAgentExecRuntime,
      }),
    ).rejects.toThrow(/requires OS identity separation/u);
  });
});
