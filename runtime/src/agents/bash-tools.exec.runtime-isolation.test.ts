import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtimeMocks = vi.hoisted(() => ({
  callGatewayTool: vi.fn(),
  prepareAgentExecRuntime: vi.fn(),
  prepareAgentExecVaultConnection: vi.fn(),
  prepareAgentExecVaultImport: vi.fn(),
  prepareAgentExecVaultReferenceUse: vi.fn(),
  prepareAgentExecVaultReferenceSecrets: vi.fn(),
  prepareAgentExecVaultUse: vi.fn(),
  releaseAgentExecVaultUse: vi.fn(),
  prepareConnectionUse: vi.fn(),
  findVaultCommandRefs: vi.fn((): string[] => []),
  sessionInputDeliver: vi.fn(async () => ({
    deliveryId: "delivery-1",
    status: "queued" as const,
  })),
}));

vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: runtimeMocks.callGatewayTool,
  readGatewayCallOptions: vi.fn(() => ({})),
}));

vi.mock("../infra/exec-runtime.js", () => ({
  prepareAgentExecRuntime: runtimeMocks.prepareAgentExecRuntime,
}));

vi.mock("../vault/agent-exec-use.js", async (importOriginal) => ({
  findVaultReferenceOccurrences: (await importOriginal<typeof import("../vault/agent-exec-use.js")>())
    .findVaultReferenceOccurrences,
  // The Easy Rider exec path reads the literal reference tokens, and refuses
  // before it would ever resolve one, so both come from the real module.
  findVaultReferenceTokens: (await importOriginal<typeof import("../vault/agent-exec-use.js")>())
    .findVaultReferenceTokens,
  prepareAgentExecVaultReferenceSecrets: runtimeMocks.prepareAgentExecVaultReferenceSecrets,
  findVaultCommandRefs: runtimeMocks.findVaultCommandRefs,
  prepareAgentExecVaultConnection: runtimeMocks.prepareAgentExecVaultConnection,
  prepareAgentExecVaultImport: runtimeMocks.prepareAgentExecVaultImport,
  prepareAgentExecVaultReferenceUse: runtimeMocks.prepareAgentExecVaultReferenceUse,
  prepareAgentExecVaultUse: runtimeMocks.prepareAgentExecVaultUse,
  releaseAgentExecVaultUse: runtimeMocks.releaseAgentExecVaultUse,
  settleAgentExecVaultUse: async <T>(process: Promise<T>, cleanup: () => Promise<void>) => {
    try {
      return await process;
    } finally {
      await cleanup();
    }
  },
}));

vi.mock("../plugins/runtime/index.js", () => ({
  createPluginRuntime: () => ({
    sessionInput: { deliver: runtimeMocks.sessionInputDeliver },
  }),
}));

describe("exec agent runtime isolation", () => {
  let createExecTool: typeof import("./bash-tools.exec.js").createExecTool;

  beforeEach(async () => {
    vi.resetModules();
    runtimeMocks.callGatewayTool.mockReset();
    runtimeMocks.callGatewayTool.mockRejectedValue(new Error("unexpected exec approval"));
    runtimeMocks.prepareAgentExecRuntime.mockReset();
    runtimeMocks.prepareAgentExecVaultConnection.mockReset();
    runtimeMocks.prepareAgentExecVaultImport.mockReset();
    runtimeMocks.prepareAgentExecVaultReferenceUse.mockReset();
    runtimeMocks.prepareAgentExecVaultUse.mockReset();
    runtimeMocks.releaseAgentExecVaultUse.mockReset();
    runtimeMocks.releaseAgentExecVaultUse.mockResolvedValue(undefined);
    runtimeMocks.prepareConnectionUse.mockReset();
    runtimeMocks.findVaultCommandRefs.mockReset();
    runtimeMocks.findVaultCommandRefs.mockReturnValue([]);
    runtimeMocks.sessionInputDeliver.mockClear();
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

    await expect(tool.execute("runtime-vault", { command, vaultBinding: "binding-1" })).rejects.toThrow(
      "prepared vault sentinel",
    );
    expect(runtimeMocks.prepareAgentExecRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        command,
        agentId: expect.stringMatching(/^vault-secure:/u),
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
    expect(runtimeMocks.releaseAgentExecVaultUse).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionIds: ["session-1"],
        agentId: "worker-a",
        runtimeIdentity: "uid:22001",
      }),
    );
    expect(runtimeMocks.callGatewayTool).not.toHaveBeenCalled();
    expect(JSON.stringify(runtimeMocks.prepareAgentExecRuntime.mock.calls)).not.toContain("vault-session:opaque");
  });

  it("captures command stdout into Vault without exposing material to exec", async () => {
    const command = "hue-cli create-key --output-only";
    runtimeMocks.prepareAgentExecVaultImport.mockResolvedValue({
      environment: {
        EASY_VAULT_IMPORT_URL: "http://127.0.0.1:18789/__jobs__/vault/import",
        EASY_VAULT_IMPORT_CAPABILITY: "agent-import:opaque-capability",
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
        EASY_VAULT_IMPORT_URL: "http://127.0.0.1:18789/__jobs__/vault/import",
        EASY_VAULT_IMPORT_CAPABILITY: "agent-import:opaque-capability",
      });
      throw new Error("prepared import sentinel");
    });
    const tool = createExecTool({
      host: "gateway",
      security: "full",
      ask: "off",
      agentId: "worker-a",
      sessionKey: "agent:worker-a:test:vault-import",
      cwd: process.cwd(),
      allowBackground: false,
    });

    await expect(
      tool.execute("runtime-vault-import", {
        command,
        vaultImport: {
          name: "hue-app-key",
          title: "Hue application key",
          kind: "api-key",
          aliases: ["HUE_APPLICATION_KEY"],
        },
      }),
    ).rejects.toThrow("prepared import sentinel");
    expect(runtimeMocks.prepareAgentExecRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        command,
        agentId: expect.stringMatching(/^vault-secure:/u),
        legacyCredentialAccess: false,
        usePty: false,
        shell: {
          command: "/usr/local/bin/easy-vault",
          args: expect.arrayContaining(["import", "--"]),
        },
      }),
    );
    expect(runtimeMocks.prepareAgentExecVaultImport).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ name: "hue-app-key", kind: "api-key" }),
        agentId: "worker-a",
        runtimeIdentity: "uid:22001",
      }),
    );
    expect(runtimeMocks.prepareAgentExecVaultUse).not.toHaveBeenCalled();
    expect(runtimeMocks.prepareAgentExecVaultReferenceUse).not.toHaveBeenCalled();
  });

  it("rejects background and mixed-reference Vault imports before runtime preparation", async () => {
    const tool = createExecTool({
      host: "gateway",
      security: "full",
      ask: "off",
      agentId: "worker-a",
      sessionKey: "agent:worker-a:test:vault-import-invalid",
      cwd: process.cwd(),
    });

    await expect(
      tool.execute("runtime-vault-import-background", {
        command: "generate-key",
        vaultImport: { name: "generated-key" },
        background: true,
      }),
    ).rejects.toThrow(/must run synchronously/u);
    runtimeMocks.findVaultCommandRefs.mockReturnValue(["item-1"]);
    await expect(
      tool.execute("runtime-vault-import-mixed", {
        command: "easy-vault tool vault:{item-1}",
        vaultImport: { name: "generated-key" },
      }),
    ).rejects.toThrow(/Use only one/u);
    expect(runtimeMocks.prepareAgentExecRuntime).not.toHaveBeenCalled();
  });

  it("derives isolated GWS state from an accessible connection ref", async () => {
    const connectionRef = { source: "vault" as const, provider: "easy" as const, id: "item-1" };
    runtimeMocks.prepareAgentExecVaultConnection.mockResolvedValue({
      itemId: "item-1",
      consumer: "google-workspace",
    });
    runtimeMocks.prepareAgentExecRuntime.mockImplementation(async (input) => {
      expect(input.command).toBe("gws schema calendar.events.list");
      expect(input.command).not.toContain("item-1");
      const env = await input.augmentEnvironment({
        env: input.env,
        runtimeIdentity: "uid:22001",
        principal: {
          runtimeIdentity: "uid:22001",
          homeDir: "/home/ocr-secure",
        },
      });
      expect(env.GOOGLE_WORKSPACE_CLI_CONFIG_DIR).toMatch(/^\/home\/ocr-secure\/\.cache\/easy\/gws\/[a-f0-9]{64}$/u);
      expect(env).not.toHaveProperty("EASY_AGENT_CACHE_DIR");
      throw new Error("prepared connection sentinel");
    });
    const tool = createExecTool({
      host: "gateway",
      security: "allowlist",
      ask: "always",
      agentId: "worker-a",
      sessionKey: "agent:worker-a:test:gws-schema",
      cwd: process.cwd(),
      allowBackground: false,
    });

    await expect(
      tool.execute("runtime-gws-schema", {
        command: "gws schema calendar.events.list",
        connectionRef,
      }),
    ).rejects.toThrow("prepared connection sentinel");
    expect(runtimeMocks.prepareAgentExecRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: expect.stringMatching(/^vault-secure:/u),
        legacyCredentialAccess: false,
        shell: expect.not.objectContaining({ command: "/usr/local/bin/easy-vault" }),
      }),
    );
    expect(runtimeMocks.prepareAgentExecVaultConnection).toHaveBeenCalledWith(
      expect.objectContaining({ connectionRef, agentId: "worker-a" }),
    );
    expect(runtimeMocks.prepareAgentExecVaultUse).not.toHaveBeenCalled();
    expect(runtimeMocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("derives the same isolated GWS state from the approved binding item", async () => {
    runtimeMocks.prepareAgentExecVaultUse.mockResolvedValue({
      bindingId: "binding-1",
      sessionId: "session-1",
      itemId: "item-1",
      consumer: "google-workspace",
      environment: {
        GOOGLE_WORKSPACE_CLI_TOKEN: "easy-vault:session-1", // secret-scan-ok: synthetic marker
      },
    });
    runtimeMocks.prepareAgentExecRuntime.mockImplementation(async (input) => {
      const env = await input.augmentEnvironment({
        env: input.env,
        runtimeIdentity: "uid:22001",
        principal: {
          runtimeIdentity: "uid:22001",
          homeDir: "/home/ocr-secure",
        },
      });
      expect(env).toMatchObject({
        GOOGLE_WORKSPACE_CLI_TOKEN: "easy-vault:session-1", // secret-scan-ok: synthetic marker
      });
      expect(env.GOOGLE_WORKSPACE_CLI_CONFIG_DIR).toMatch(/^\/home\/ocr-secure\/\.cache\/easy\/gws\/[a-f0-9]{64}$/u);
      throw new Error("prepared GWS binding sentinel");
    });
    const tool = createExecTool({
      host: "gateway",
      security: "full",
      ask: "off",
      agentId: "worker-a",
      sessionKey: "agent:worker-a:test:gws-binding",
      cwd: process.cwd(),
      allowBackground: false,
    });

    await expect(
      tool.execute("runtime-gws-binding", {
        command: 'gws calendar events list --params \'{"calendarId":"primary"}\'',
        vaultBinding: "binding-1",
      }),
    ).rejects.toThrow("prepared GWS binding sentinel");
  });

  it("derives and closes a Google API proxy session from the stable connection ref", async () => {
    const connectionRef = {
      source: "connection" as const,
      provider: "easy" as const,
      adapter: "google-workspace",
      id: "item-1",
    };
    runtimeMocks.prepareConnectionUse.mockResolvedValue({
      status: "ready",
      connectionRef,
      bindingId: "binding-1",
      consumer: "google-workspace",
      purpose: "use Google Calendar read-only through a connected runtime",
    });
    runtimeMocks.prepareAgentExecVaultUse.mockResolvedValue({
      bindingId: "binding-1",
      sessionId: "session-1",
      itemId: "item-1",
      consumer: "google-workspace",
      environment: {
        GOOGLE_WORKSPACE_CLI_TOKEN: "easy-vault:session-1", // secret-scan-ok: synthetic marker
      },
    });
    runtimeMocks.prepareAgentExecRuntime.mockImplementation(async (input) => {
      const env = await input.augmentEnvironment({
        env: input.env,
        runtimeIdentity: "uid:22001",
        principal: {
          runtimeIdentity: "uid:22001",
          homeDir: "/home/ocr-secure",
        },
      });
      expect(env).toMatchObject({
        GOOGLE_WORKSPACE_CLI_TOKEN: "easy-vault:session-1", // secret-scan-ok: synthetic marker
      });
      expect(env.GOOGLE_WORKSPACE_CLI_CONFIG_DIR).toMatch(/^\/home\/ocr-secure\/\.cache\/easy\/gws\/[a-f0-9]{64}$/u);
      throw new Error("prepared automatic GWS sentinel");
    });
    const tool = createExecTool(
      {
        host: "gateway",
        security: "full",
        ask: "off",
        agentId: "worker-a",
        sessionKey: "agent:worker-a:test:gws-api-ref",
        cwd: process.cwd(),
        allowBackground: false,
      },
      {
        getConnectionRuntime: () => ({ prepareUse: runtimeMocks.prepareConnectionUse }) as never,
        getSessionProjectId: () => "project-a",
      },
    );

    await expect(
      tool.execute("runtime-gws-api-ref", {
        command: `gws calendar events list --params '{"calendarId":"primary"}'`,
        connectionRef,
      }),
    ).rejects.toThrow("prepared automatic GWS sentinel");
    expect(runtimeMocks.prepareConnectionUse).toHaveBeenCalledWith({
      connectionRef,
      capability: "calendar",
      access: "readonly",
      transport: "proxy",
      caller: {
        sessionKey: "agent:worker-a:test:gws-api-ref",
        agentId: "worker-a",
        projectId: "project-a",
      },
    });
    expect(runtimeMocks.prepareAgentExecVaultUse).toHaveBeenCalledWith(
      expect.objectContaining({
        bindingId: "binding-1",
        agentId: "worker-a",
        runtimeIdentity: "uid:22001",
      }),
    );
    expect(runtimeMocks.releaseAgentExecVaultUse).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionIds: ["session-1"],
        runtimeIdentity: "uid:22001",
      }),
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

    await expect(tool.execute("runtime-vault-refs", { command })).rejects.toThrow("prepared command refs sentinel");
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
