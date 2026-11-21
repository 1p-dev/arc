import { describe, expect, it, vi } from "vitest";

/**
 * harness_setup readies a coding harness for Arc's own ACP client, which is part of the gateway: it turns the acp
 * block on, clears what the retired acpx plugin left, and needs no restart. It replaced oc_acpx_setup, which had to
 * wait for a restart that loaded the acpx plugin (#541).
 */

const written = vi.hoisted(() => ({ config: undefined as Record<string, any> | undefined }));

vi.mock("../../runtime/src/agents/claude-cli-provision.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/claude-cli-provision.js")>()),
  hasCanonicalCliCredentialFile: () => true,
  provisionCliFromCanonical: async () => ({ provisioned: true, path: "/tmp/claude-credentials.json", profileId: "anthropic:test" }),
}));

vi.mock("../../runtime/src/agents/tools/site-admin.js", () => ({
  mutateConfigSafely: vi.fn(async (mutate: (config: Record<string, any>) => void) => {
    const config: Record<string, any> = {
      plugins: { allow: ["discord", "acpx"], entries: { acpx: { enabled: true, config: { permissionMode: "approve-all" } }, discord: {} } },
      acp: { backend: "acpx", allowedAgents: ["claude"] },
    };
    mutate(config);
    written.config = config;
    return { ok: true, diff: { changeCount: 1, changes: [{ path: "acp", kind: "changed" }] }, backup: "1p.test.bak.json" };
  }),
}));

import { createHarnessSetupTool } from "../../runtime/src/agents/tools/harness-setup.js";

async function run(agent: string): Promise<Record<string, any>> {
  return (await createHarnessSetupTool().execute("t1", { agent })) as Record<string, any>;
}

describe("harness_setup", () => {
  it("turns the acp block on, keeps who may drive it, and clears the retired acpx plugin's entries", async () => {
    const result = await run("claude");
    expect(result.status).toBe("ok");
    expect(written.config?.acp).toEqual({ allowedAgents: ["claude"], enabled: true, dispatch: { enabled: true } });
    expect(written.config?.plugins).toEqual({ allow: ["discord"], entries: { discord: {} } });
    expect(result.nextStep).toMatch(/^Ready/);
    expect(result.adapter).toContain("@agentclientprotocol/claude-agent-acp@");
  });

  it("knows every harness Arc defines, and names them all when asked for one it does not", async () => {
    const result = await run("no-such-harness");
    expect(result.status).toBe("error");
    for (const harness of ["claude", "codex", "gemini", "kimi", "opencode", "pi"]) {
      expect(result.message).toContain(harness);
    }
  });

  it("refuses a harness whose only sign-in is a Vault binding, and changes nothing", async () => {
    written.config = undefined;
    const result = await run("gemini");
    expect(result).toMatchObject({ status: "error", error: "harness_not_runnable" });
    expect(written.config).toBeUndefined();
  });

  it("says a native-login harness's own login is for oc_acp_test to check", async () => {
    const result = await run("kimi");
    expect(result.authConnected).toBeNull();
    expect(result.nextStep).toMatch(/oc_acp_test/);
  });
});
