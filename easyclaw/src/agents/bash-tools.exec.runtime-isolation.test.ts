import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deriveAgentRuntimePrincipalSpec } from "../runtime-principals/identity.js";

const runtimeMocks = vi.hoisted(() => ({
  callGatewayTool: vi.fn(),
  prepareAgentExecRuntime: vi.fn(),
  prepareAgentExecVaultReferenceUse: vi.fn(),
  prepareAgentExecVaultUse: vi.fn(),
  findVaultCommandRefs: vi.fn((): string[] => []),
}));

vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: runtimeMocks.callGatewayTool,
  readGatewayCallOptions: vi.fn(() => ({})),
}));

vi.mock("../infra/exec-runtime.js", () => ({
  prepareAgentExecRuntime: runtimeMocks.prepareAgentExecRuntime,
}));

vi.mock("../vault/agent-exec-use.js", () => ({
  findVaultCommandRefs: runtimeMocks.findVaultCommandRefs,
  prepareAgentExecVaultReferenceUse: runtimeMocks.prepareAgentExecVaultReferenceUse,
  prepareAgentExecVaultUse: runtimeMocks.prepareAgentExecVaultUse,
}));

describe("exec agent runtime isolation", () => {
  let createExecTool: typeof import("./bash-tools.exec.js").createExecTool;

  beforeEach(async () => {
    vi.resetModules();
    runtimeMocks.callGatewayTool.mockReset();
    runtimeMocks.callGatewayTool.mockRejectedValue(new Error("unexpected exec approval"));
    runtimeMocks.prepareAgentExecRuntime.mockReset();
    runtimeMocks.prepareAgentExecVaultReferenceUse.mockReset();
    runtimeMocks.prepareAgentExecVaultUse.mockReset();
    runtimeMocks.findVaultCommandRefs.mockReset();
    runtimeMocks.findVaultCommandRefs.mockReturnValue([]);
    runtimeMocks.prepareAgentExecRuntime.mockRejectedValue(new Error("isolation sentinel"));
    ({ createExecTool } = await import("./bash-tools.exec.js"));
  });

  afterEach(() => {
    delete process.env.LEGACY_COMPAT_API_KEY;
  });

  it("passes an approved binding separately without rewriting the command", async () => {
    const command = "printf '%s' \"$EXAMPLE_API_KEY\"";
    process.env.LEGACY_COMPAT_API_KEY = "legacy-environment-value"; // secret-scan-ok
    runtimeMocks.prepareAgentExecVaultUse.mockResolvedValue({
      bindingId: "binding-1",
      sessionId: "session-1",
      environment: {
        EASY_VAULT_CAPABILITY: "vault-session:opaque",
        EXAMPLE_API_KEY: "easy-vault:session-1",
      },
    });
    runtimeMocks.prepareAgentExecRuntime.mockImplementation(async (input) => {
      expect(input.env.LEGACY_COMPAT_API_KEY).toBeUndefined();
      const env = await input.augmentEnvironment({
        env: input.env,
        runtimeIdentity: "uid:22001",
        principal: { runtimeIdentity: "uid:22001" },
      });
      expect(env).toMatchObject({
        EASY_VAULT_CAPABILITY: "vault-session:opaque",
        EXAMPLE_API_KEY: "easy-vault:session-1",
      });
      throw new Error("prepared vault sentinel");
    });
    const tool = createExecTool({
      host: "gateway",
      security: "full",
      ask: "always",
      agentId: "worker-a",
      sessionKey: "agent:worker-a:test:vault",
      cwd: process.cwd(),
      allowBackground: false,
    });

    await expect(
      tool.execute("runtime-vault", { command, vaultBinding: "binding-1" }),
    ).rejects.toThrow("prepared vault sentinel");
    expect(runtimeMocks.prepareAgentExecRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        command,
        agentId: expect.stringMatching(/^vault-secure:/u),
        agentCache: expect.objectContaining({
          agentKey: deriveAgentRuntimePrincipalSpec("worker-a").principalKey,
        }),
        legacyCredentialAccess: false,
        shell: {
          command: "/usr/local/bin/easy-vault",
          args: expect.arrayContaining(["use", "--"]),
        },
      }),
    );
    expect(runtimeMocks.prepareAgentExecVaultUse).toHaveBeenCalledWith(
      expect.objectContaining({
        bindingId: "binding-1",
        agentId: "worker-a",
        runtimeIdentity: "uid:22001",
      }),
    );
    expect(runtimeMocks.callGatewayTool).not.toHaveBeenCalled();
    expect(JSON.stringify(runtimeMocks.prepareAgentExecRuntime.mock.calls)).not.toContain(
      "vault-session:opaque",
    );
  });

  it("fails before command spawn when a structured Vault binding cannot open", async () => {
    runtimeMocks.prepareAgentExecVaultUse.mockRejectedValue(new Error("binding preflight failed"));
    runtimeMocks.prepareAgentExecRuntime.mockImplementation(async (input) => {
      expect(input.augmentEnvironment).toBeTypeOf("function");
      await input.augmentEnvironment!({
        env: input.env,
        runtimeIdentity: "uid:22001",
        principal: { runtimeIdentity: "uid:22001" },
      });
      throw new Error("command spawn must not be reached");
    });
    const tool = createExecTool({
      host: "gateway",
      security: "allowlist",
      ask: "always",
      agentId: "worker-a",
      sessionKey: "agent:worker-a:test:vault-binding-preflight",
      cwd: process.cwd(),
      allowBackground: false,
    });

    await expect(
      tool.execute("runtime-vault-preflight", {
        command: "gws calendar events list --calendar-id primary",
        vaultBinding: "binding-1",
      }),
    ).rejects.toThrow("binding preflight failed");
    expect(runtimeMocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("defaults an approved binding to the isolated local gateway runtime", async () => {
    const tool = createExecTool({
      security: "full",
      ask: "off",
      agentId: "worker-a",
      sessionKey: "agent:worker-a:test:vault-default-host",
      cwd: process.cwd(),
      allowBackground: false,
    });

    await expect(
      tool.execute("runtime-vault-default-host", {
        command: "printf 'brokered command'",
        vaultBinding: "binding-1",
      }),
    ).rejects.toThrow("isolation sentinel");
    expect(runtimeMocks.prepareAgentExecRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: expect.stringMatching(/^vault-secure:/u),
        legacyCredentialAccess: false,
      }),
    );
  });

  it("prepares immutable command refs without a model-supplied binding ID", async () => {
    const command = "easy-vault tool --password vault:{item-1}";
    runtimeMocks.findVaultCommandRefs.mockReturnValue(["item-1"]);
    runtimeMocks.prepareAgentExecVaultReferenceUse.mockResolvedValue({
      bindingId: "binding-1",
      sessionId: "session-1",
      bindingIds: ["binding-1"],
      sessionIds: ["session-1"],
      environment: { EASY_VAULT_REF_CAPABILITIES: "opaque-map" },
    });
    runtimeMocks.prepareAgentExecRuntime.mockImplementation(async (input) => {
      const env = await input.augmentEnvironment({
        env: input.env,
        runtimeIdentity: "uid:22001",
        principal: { runtimeIdentity: "uid:22001" },
      });
      expect(env.EASY_VAULT_REF_CAPABILITIES).toBe("opaque-map");
      throw new Error("prepared command refs sentinel");
    });
    const tool = createExecTool({
      host: "gateway",
      security: "full",
      ask: "off",
      agentId: "worker-a",
      sessionKey: "agent:worker-a:test:vault-refs",
      cwd: process.cwd(),
      allowBackground: false,
    });

    await expect(tool.execute("runtime-vault-refs", { command })).rejects.toThrow(
      "prepared command refs sentinel",
    );
    expect(runtimeMocks.prepareAgentExecRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        command,
        agentId: expect.stringMatching(/^vault-secure:/u),
        legacyCredentialAccess: false,
        shell: expect.not.objectContaining({ command: "/usr/local/bin/easy-vault" }),
      }),
    );
    expect(runtimeMocks.prepareAgentExecVaultReferenceUse).toHaveBeenCalledWith(
      expect.objectContaining({
        itemIds: ["item-1"],
        command,
        agentId: "worker-a",
        runtimeIdentity: "uid:22001",
      }),
    );
    expect(runtimeMocks.prepareAgentExecVaultUse).not.toHaveBeenCalled();
  });

  it("does not bypass the agent runtime boundary for elevated gateway execution", async () => {
    const tool = createExecTool({
      host: "gateway",
      security: "full",
      ask: "off",
      agentId: "worker-a",
      cwd: process.cwd(),
      allowBackground: false,
      elevated: { enabled: true, allowed: true, defaultLevel: "full" },
    });

    await expect(
      tool.execute("runtime-isolation", {
        command: "node -e \"process.stdout.write('direct execution must not happen')\"",
        elevated: true,
      }),
    ).rejects.toThrow("isolation sentinel");
    expect(runtimeMocks.prepareAgentExecRuntime).toHaveBeenCalledOnce();
  });

  it("does not bypass runtime preparation when the trusted workspace is absent", async () => {
    const tool = createExecTool({
      host: "gateway",
      security: "full",
      ask: "off",
      agentId: "worker-a",
      allowBackground: false,
    });

    await expect(
      tool.execute("runtime-isolation", {
        command: "node -e \"process.stdout.write('direct execution must not happen')\"",
      }),
    ).rejects.toThrow("isolation sentinel");
    expect(runtimeMocks.prepareAgentExecRuntime).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceRoot: undefined }),
    );
  });
});
