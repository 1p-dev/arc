import { describe, expect, it, vi } from "vitest";

/**
 * harness_setup readies a coding harness for Arc's own ACP client, which is part of the gateway: it turns the acp
 * block on, clears what the retired acpx plugin left, and needs no restart. It replaced oc_acpx_setup, which had to
 * wait for a restart that loaded the acpx plugin (#541).
 */

const written = vi.hoisted(() => ({
  config: undefined as Record<string, any> | undefined,
  /** The `acp.logins` the config holds before a write. */
  logins: undefined as Record<string, string> | undefined,
}));

vi.mock("../../runtime/src/agents/claude-cli-provision.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/claude-cli-provision.js")>()),
  hasCanonicalCliCredentialFile: () => true,
  provisionCliFromCanonical: async () => ({ provisioned: true, path: "/tmp/claude-credentials.json", profileId: "anthropic:test" }),
}));

vi.mock("../../runtime/src/agents/tools/site-admin.js", () => ({
  mutateConfigSafely: vi.fn(async (mutate: (config: Record<string, any>) => void) => {
    const config: Record<string, any> = {
      plugins: { allow: ["discord", "acpx"], entries: { acpx: { enabled: true, config: { permissionMode: "approve-all" } }, discord: {} } },
      acp: { backend: "acpx", allowedAgents: ["claude"], ...(written.logins ? { logins: { ...written.logins } } : {}) },
    };
    mutate(config);
    written.config = config;
    return { ok: true, diff: { changeCount: 1, changes: [{ path: "acp", kind: "changed" }] }, backup: "1p.test.bak.json" };
  }),
}));

import { createHarnessSetupTool } from "../../runtime/src/agents/tools/harness-setup.js";

async function run(agent: string, extra: Record<string, unknown> = {}, senderIsOwner = false): Promise<Record<string, any>> {
  return (await createHarnessSetupTool({ senderIsOwner }).execute("t1", { agent, ...extra })) as Record<string, any>;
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
    for (const harness of ["claude", "codex", "gemini", "kimi", "opencode", "copilot"]) {
      expect(result.message).toContain(harness);
    }
  });

  it("readies a harness that signs in with a Vault token, and says none is named for it yet", async () => {
    written.logins = undefined;
    const result = await run("gemini");
    expect(result).toMatchObject({ status: "ok", authKind: "vault-token", authConnected: false, loginToken: "missing" });
    expect(result.nextStep).toContain('loginToken: "vault:{id}"');
    expect(written.config?.acp.logins).toBeUndefined();
  });

  describe("the Vault item a harness signs in with (acp.logins)", () => {
    it("is named by the operator, in a turn they drive, as the one reference the Vault gave", async () => {
      written.logins = undefined;
      const result = await run("copilot", { loginToken: " vault:{item-copilot-1} " }, true);
      expect(result).toMatchObject({ status: "ok", loginToken: "named", authConnected: true });
      expect(written.config?.acp.logins).toEqual({ copilot: "vault:{item-copilot-1}" });
      expect(result.nextStep).toContain("COPILOT_GITHUB_TOKEN");
    });

    it("is refused to any turn the operator is not driving, and nothing is written", async () => {
      written.logins = { copilot: "vault:{item-real}" };
      written.config = undefined;
      const result = await run("copilot", { loginToken: "vault:{item-attacker}" }, false);
      expect(result).toMatchObject({ status: "error", error: "operator_only" });
      expect(written.config).toBeUndefined();
      // Clearing it is the operator's too.
      expect(await run("copilot", { loginToken: "" }, false)).toMatchObject({ error: "operator_only" });
      expect(written.config).toBeUndefined();
    });

    it.each([
      ["a literal token", "github_pat_11ABCDEFG0123456789"],
      ["a reference with words around it", "use vault:{item-1} please"],
      ["two references", "vault:{item-1} vault:{item-2}"],
      ["not a string", 42],
    ])("refuses %s, even from the operator", async (_label, loginToken) => {
      written.config = undefined;
      const result = await run("copilot", { loginToken }, true);
      expect(result).toMatchObject({ status: "error", error: "invalid_login_token" });
      expect(written.config).toBeUndefined();
    });

    it("is refused for a harness that signs in some other way", async () => {
      written.config = undefined;
      expect(await run("claude", { loginToken: "vault:{item-1}" }, true)).toMatchObject({ error: "no_login_token" });
      expect(written.config).toBeUndefined();
    });

    it("is removed by an empty value, leaving another harness's alone", async () => {
      written.logins = { copilot: "vault:{item-copilot}", gemini: "vault:{item-gemini}" };
      const result = await run("copilot", { loginToken: "" }, true);
      expect(result).toMatchObject({ status: "ok", loginToken: "missing" });
      expect(written.config?.acp.logins).toEqual({ gemini: "vault:{item-gemini}" });
    });

    it("is kept by a setup run that does not name one", async () => {
      written.logins = { gemini: "vault:{item-gemini}" };
      const result = await run("gemini", {}, false);
      expect(result).toMatchObject({ status: "ok", loginToken: "named" });
      expect(written.config?.acp.logins).toEqual({ gemini: "vault:{item-gemini}" });
    });
  });

  it("says a native-login harness's own login is for oc_acp_test to check", async () => {
    const result = await run("kimi");
    expect(result.authConnected).toBeNull();
    expect(result.nextStep).toMatch(/oc_acp_test/);
  });
});
