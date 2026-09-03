import { describe, expect, it, vi } from "vitest";
import type { prepareAgentExecRuntime } from "../../runtime/src/infra/exec-runtime.js";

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
        EASY_GATEWAY_TOKEN: "gateway-secret", // pragma: allowlist secret
        SIDECAR__ADMIN_TOKEN: "admin-secret", // pragma: allowlist secret
        OPENCLAW_AUTH_PROFILE: "profile-secret", // pragma: allowlist secret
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
  // below is derived from the spellings: renaming the runtime token's legacy
  // spelling to EASY_GATEWAY_TOKEN (2cfc08147, "feat(env): flip the read sites
  // -- EASY_* is canonical, tool-applied") moved that name ahead of
  // FLOW_PROVIDER_GRANT. The
  // rename tool rewrote the identifier inside this regex and could not know the
  // literal encoded a sort.
  it("rejects requested credentials and capabilities", () => {
    expect(() =>
      buildCleanAgentChildEnvironment({
        installationProfile: "vault-native",
        requestedEnv: {
          EASY_GATEWAY_TOKEN: "gateway-secret", // pragma: allowlist secret
          FLOW_PROVIDER_GRANT: "grant-secret", // pragma: allowlist secret
        },
      }),
    ).toThrow(/EASY_GATEWAY_TOKEN, FLOW_PROVIDER_GRANT/u);
  });

  it("keeps legacy source and requested credentials on compatibility installations", () => {
    const env = buildCleanAgentChildEnvironment({
      installationProfile: "legacy-compatible",
      platform: "linux",
      sourceEnv: {
        PATH: "/usr/bin",
        GOG_KEYRING_PASSWORD: "legacy-keyring-password", // secret-scan-ok
        EASY_VAULT_CAPABILITY: "blocked-vault-control", // secret-scan-ok
      },
      requestedEnv: { SERVICE_API_KEY: "legacy-service-key" }, // secret-scan-ok
    });

    expect(env).toEqual({
      PATH: "/usr/bin",
      GOG_KEYRING_PASSWORD: "legacy-keyring-password", // secret-scan-ok
      SERVICE_API_KEY: "legacy-service-key", // secret-scan-ok
    });
  });

  it("continues ordinary execution when identity isolation is unavailable", async () => {
    const prepareRuntime = vi.fn(async (input: Parameters<typeof prepareAgentExecRuntime>[0]) => ({
      mode: "direct" as const,
      identityStatus: "unavailable" as const,
      identityReason: "runtime helper unavailable",
      command: input.command,
      execCommand: input.command,
      workdir: input.workdir,
      // The direct arm carries both, and the real builder fills them from the
      // same source (runtime/src/infra/exec-runtime.ts:194). Without it the
      // mock was a runtime no caller can be handed, and the cast below hid it.
      transportEnv: input.env,
      env: input.env,
      usePty: false,
      runtimeIdentity: undefined,
    }));

    const launch = await prepareAgentChildLaunch(
      {
        principalId: "alpha",
        argv: ["node", "server.js"],
        cwd: "/workspaces/alpha",
        workspaceRoot: "/workspaces/alpha",
        env: { PATH: "/usr/bin" },
        platform: "win32",
      },
      { prepareRuntime: prepareRuntime },
    );

    expect(launch).toMatchObject({
      mode: "direct",
      identityStatus: "unavailable",
      command: "node",
      args: ["server.js"],
      env: { PATH: "/usr/bin" },
    });
  });

  it("fails privileged execution closed without identity isolation", async () => {
    const augmentEnvironment = vi.fn(async ({ env }: AgentChildEnvironmentAugmentContext) => ({
      ...env,
      EASY_RUNTIME_GATEWAY_CAPABILITY: "elrc_test",
    }));
    const prepareRuntime = vi.fn(async (input: Parameters<typeof prepareAgentExecRuntime>[0]) => ({
      mode: "direct" as const,
      identityStatus: "unavailable" as const,
      identityReason: "runtime helper unavailable",
      command: input.command,
      execCommand: input.command,
      workdir: input.workdir,
      // The direct arm carries both, and the real builder fills them from the
      // same source (runtime/src/infra/exec-runtime.ts:194). Without it the
      // mock was a runtime no caller can be handed, and the cast below hid it.
      transportEnv: input.env,
      env: input.env,
      usePty: false,
      runtimeIdentity: undefined,
    }));

    await expect(
      prepareAgentChildLaunch(
        {
          principalId: "provider:alpha",
          argv: ["node", "provider.mjs"],
          cwd: "/workspaces/alpha/provider",
          workspaceRoot: "/workspaces/alpha",
          env: { PATH: "/usr/bin" },
          requireIsolation: true,
          augmentEnvironment,
        },
        { prepareRuntime: prepareRuntime },
      ),
    ).rejects.toThrow(/requires OS identity separation/u);
    expect(augmentEnvironment).not.toHaveBeenCalled();
  });

  it("fails agent-owned execution closed on Linux without identity isolation", async () => {
    const prepareRuntime = vi.fn(async (input: Parameters<typeof prepareAgentExecRuntime>[0]) => ({
      mode: "direct" as const,
      identityStatus: "unavailable" as const,
      identityReason: "runtime helper unavailable",
      command: input.command,
      execCommand: input.command,
      workdir: input.workdir,
      // The direct arm carries both, and the real builder fills them from the
      // same source (runtime/src/infra/exec-runtime.ts:194). Without it the
      // mock was a runtime no caller can be handed, and the cast below hid it.
      transportEnv: input.env,
      env: input.env,
      usePty: false,
      runtimeIdentity: undefined,
    }));

    await expect(
      prepareAgentChildLaunch(
        {
          principalId: "alpha",
          argv: ["node", "server.js"],
          cwd: "/workspaces/alpha",
          workspaceRoot: "/workspaces/alpha",
          env: { PATH: "/usr/bin" },
          platform: "linux",
        },
        { prepareRuntime: prepareRuntime },
      ),
    ).rejects.toThrow(/requires OS identity separation/u);
  });
});
