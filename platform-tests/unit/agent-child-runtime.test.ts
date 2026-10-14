import { describe, expect, it, vi } from "vitest";
import { prepareAgentExecRuntime } from "../../runtime/src/infra/exec-runtime.js";

import {
  buildCleanAgentChildEnvironment,
  prepareAgentChildLaunch,
  type AgentChildEnvironmentAugmentContext,
} from "../../runtime/src/agents/child-runtime.js";

describe("agent child runtime boundary", () => {
  it("keeps only allowlisted host values and explicit non-secret values", () => {
    const env = buildCleanAgentChildEnvironment({
      installationProfile: "vault-native",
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
      requestedEnv: { APP_MODE: "production" },
    });

    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/gateway",
      APP_MODE: "production",
    });
  });

  // `child-runtime.ts` sorts the blocked keys into the refusal, so the order
  // below is derived from the spellings, not from the request: the runtime
  // token's name has moved twice (to EASY_GATEWAY_TOKEN in 2cfc08147, then to
  // PLAYER_ONE_GATEWAY_TOKEN in the Player One rename), and each move changed
  // where it sorts against FLOW_PROVIDER_GRANT. A rename tool rewrites the
  // identifier inside this regex without knowing the literal encodes a sort.
  it("rejects requested credentials and capabilities", () => {
    expect(() =>
      buildCleanAgentChildEnvironment({
        installationProfile: "vault-native",
        requestedEnv: {
          PLAYER_ONE_GATEWAY_TOKEN: "gateway-secret", // pragma: allowlist secret
          FLOW_PROVIDER_GRANT: "grant-secret", // pragma: allowlist secret
        },
      }),
    ).toThrow(/FLOW_PROVIDER_GRANT, PLAYER_ONE_GATEWAY_TOKEN/u);
  });

  // Until local-ai #7 a compatibility installation also passed the host's own
  // credentials (GOG_KEYRING_PASSWORD here) to the child; the operator ended
  // that on 2026-10-11 (27d5eea8fc, `infra/agent-runtime-env.ts`). What the
  // caller requests explicitly is still admitted on that profile.
  it("withholds source credentials but keeps requested ones on compatibility installations", () => {
    const env = buildCleanAgentChildEnvironment({
      installationProfile: "legacy-compatible",
      platform: "linux",
      sourceEnv: {
        PATH: "/usr/bin",
        CUSTOMER_SETTING: "kept",
        GOG_KEYRING_PASSWORD: "legacy-keyring-password", // secret-scan-ok
        PLAYER_ONE_VAULT_CAPABILITY: "blocked-vault-control", // secret-scan-ok
      },
      requestedEnv: { SERVICE_API_KEY: "legacy-service-key" }, // secret-scan-ok
    });

    expect(env).toEqual({
      PATH: "/usr/bin",
      CUSTOMER_SETTING: "kept",
      SERVICE_API_KEY: "legacy-service-key", // secret-scan-ok
    });
  });

  it("hands the child its exact argv, the clean environment and the gateway's identity", async () => {
    const launch = await prepareAgentChildLaunch(
      {
        argv: ["node", "server.js", "--port", "5173"],
        cwd: "/workspaces/alpha",
        env: { PATH: "/usr/bin" },
        platform: "linux",
      },
      {
        prepareRuntime: (input) => prepareAgentExecRuntime({ ...input, getuid: () => 1000 }),
      },
    );

    expect(launch).toEqual({
      command: "node",
      args: ["server.js", "--port", "5173"],
      cwd: "/workspaces/alpha",
      env: { PATH: "/usr/bin" },
      runtimeIdentity: "uid:1000",
      runtimeUid: 1000,
    });
  });

  it("continues ordinary execution off Linux, where there is no identity to bind", async () => {
    const launch = await prepareAgentChildLaunch({
      argv: ["node", "server.js"],
      cwd: "/workspaces/alpha",
      env: { PATH: "/usr/bin" },
      platform: "win32",
    });

    expect(launch).toMatchObject({
      command: "node",
      args: ["server.js"],
      env: { PATH: "/usr/bin" },
    });
    expect(launch.runtimeIdentity).toBeUndefined();
    expect(launch.runtimeUid).toBeUndefined();
  });

  it("binds a privileged launch's authority to the gateway's identity", async () => {
    const augmentEnvironment = vi.fn(async ({ env, runtimeIdentity }: AgentChildEnvironmentAugmentContext) => ({
      ...env,
      PLAYER_ONE_RUNTIME_GATEWAY_CAPABILITY: `elrc_for_${runtimeIdentity}`,
    }));

    const launch = await prepareAgentChildLaunch(
      {
        argv: ["node", "provider.mjs"],
        cwd: "/workspaces/alpha/provider",
        env: { PATH: "/usr/bin" },
        platform: "linux",
        augmentEnvironment,
      },
      {
        prepareRuntime: (input) => prepareAgentExecRuntime({ ...input, getuid: () => 1000 }),
      },
    );

    expect(augmentEnvironment).toHaveBeenCalledWith({
      env: { PATH: "/usr/bin" },
      runtimeIdentity: "uid:1000",
      runtimeUid: 1000,
    });
    expect(launch.env.PLAYER_ONE_RUNTIME_GATEWAY_CAPABILITY).toBe("elrc_for_uid:1000");
  });

  it("fails a privileged launch closed where the gateway has no identity", async () => {
    const augmentEnvironment = vi.fn(async ({ env }: AgentChildEnvironmentAugmentContext) => ({
      ...env,
      PLAYER_ONE_RUNTIME_GATEWAY_CAPABILITY: "elrc_test",
    }));

    await expect(
      prepareAgentChildLaunch({
        argv: ["node", "provider.mjs"],
        cwd: "/workspaces/alpha/provider",
        env: { PATH: "/usr/bin" },
        platform: "win32",
        augmentEnvironment,
      }),
    ).rejects.toThrow(/no runtime identity on win32/u);
    expect(augmentEnvironment).not.toHaveBeenCalled();
  });

  it("refuses an empty argv", async () => {
    await expect(
      prepareAgentChildLaunch({ argv: [""], cwd: "/workspaces/alpha", env: {}, platform: "linux" }),
    ).rejects.toThrow(/must contain a command/u);
  });
});
