import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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

// Not about the exec memory guard: commands are admitted as on a host with
// memory to spare, so a loaded runner cannot refuse them (test/helpers/exec-admission.ts).
vi.mock("../infra/resource-exec-budget.js", async (importOriginal) =>
  (await import("../../test/helpers/exec-admission.js")).admitEveryExec(importOriginal),
);

vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: runtimeMocks.callGatewayTool,
  readGatewayCallOptions: vi.fn(() => ({})),
}));

vi.mock("../infra/exec-runtime.js", async (importOriginal) => ({
  // The real renderer: a test that lets a prepared command run needs it.
  ...(await importOriginal<typeof import("../infra/exec-runtime.js")>()),
  prepareAgentExecRuntime: runtimeMocks.prepareAgentExecRuntime,
}));

vi.mock("../vault/agent-exec-use.js", async (importOriginal) => ({
  findVaultReferenceOccurrences: (await importOriginal<typeof import("../vault/agent-exec-use.js")>())
    .findVaultReferenceOccurrences,
  // The Sidekick exec path reads the literal reference tokens, and refuses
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

// The four Vault shapes an exec call can carry (an approved binding, a
// connection ref, literal command refs, an import) reach the runtime with the
// broker authority injected into the child's environment only, under the
// gateway's own identity. These pins hold that seam: what the runtime is asked
// to run, what the Vault bridge is told, and what never appears in argv.
describe("exec agent Vault runtime", () => {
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
    runtimeMocks.prepareAgentExecRuntime.mockRejectedValue(new Error("runtime sentinel"));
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
        PLAYER_ONE_VAULT_CAPABILITY: "vault-session:opaque",
        EXAMPLE_API_KEY: "player-one-vault:session-1",
      },
    });
    runtimeMocks.prepareAgentExecRuntime.mockImplementation(async (input) => {
      expect(input.env.LEGACY_COMPAT_API_KEY).toBeUndefined();
      const env = await input.augmentEnvironment({
        env: input.env,
        runtimeIdentity: "uid:1000",
        runtimeUid: 1000,
      });
      expect(env).toMatchObject({
        PLAYER_ONE_VAULT_CAPABILITY: "vault-session:opaque",
        EXAMPLE_API_KEY: "player-one-vault:session-1",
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
        shell: {
          command: "/usr/local/bin/player-one-vault",
          args: expect.arrayContaining(["use", "--"]),
        },
      }),
    );
    expect(runtimeMocks.prepareAgentExecVaultUse).toHaveBeenCalledWith(
      expect.objectContaining({
        bindingId: "binding-1",
        agentId: "worker-a",
        runtimeIdentity: "uid:1000",
      }),
    );
    expect(runtimeMocks.releaseAgentExecVaultUse).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionIds: ["session-1"],
        agentId: "worker-a",
        runtimeIdentity: "uid:1000",
      }),
    );
    expect(runtimeMocks.callGatewayTool).not.toHaveBeenCalled();
    expect(JSON.stringify(runtimeMocks.prepareAgentExecRuntime.mock.calls)).not.toContain("vault-session:opaque");
  });

  it("captures command stdout into Vault without exposing material to exec", async () => {
    const command = "hue-cli create-key --output-only";
    runtimeMocks.prepareAgentExecVaultImport.mockResolvedValue({
      environment: {
        PLAYER_ONE_VAULT_IMPORT_URL: "http://127.0.0.1:18789/__jobs__/vault/import",
        PLAYER_ONE_VAULT_IMPORT_CAPABILITY: "agent-import:opaque-capability",
      },
    });
    runtimeMocks.prepareAgentExecRuntime.mockImplementation(async (input) => {
      expect(input.env.LEGACY_COMPAT_API_KEY).toBeUndefined();
      const env = await input.augmentEnvironment({
        env: input.env,
        runtimeIdentity: "uid:1000",
        runtimeUid: 1000,
      });
      expect(env).toMatchObject({
        PLAYER_ONE_VAULT_IMPORT_URL: "http://127.0.0.1:18789/__jobs__/vault/import",
        PLAYER_ONE_VAULT_IMPORT_CAPABILITY: "agent-import:opaque-capability",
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
        usePty: false,
        shell: {
          command: "/usr/local/bin/player-one-vault",
          args: expect.arrayContaining(["import", "--"]),
        },
      }),
    );
    expect(runtimeMocks.prepareAgentExecVaultImport).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ name: "hue-app-key", kind: "api-key" }),
        agentId: "worker-a",
        runtimeIdentity: "uid:1000",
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
        command: "player-one-vault tool vault:{item-1}",
        vaultImport: { name: "generated-key" },
      }),
    ).rejects.toThrow(/Use only one/u);
    expect(runtimeMocks.prepareAgentExecRuntime).not.toHaveBeenCalled();
  });

  it("derives isolated GWS state from an accessible connection ref", async () => {
    const connectionRef = { source: "vault" as const, provider: "player-one" as const, id: "item-1" };
    runtimeMocks.prepareAgentExecVaultConnection.mockResolvedValue({
      itemId: "item-1",
      consumer: "google-workspace",
    });
    runtimeMocks.prepareAgentExecRuntime.mockImplementation(async (input) => {
      expect(input.command).toBe("gws schema calendar.events.list");
      expect(input.command).not.toContain("item-1");
      const env = await input.augmentEnvironment({
        env: { ...input.env, HOME: "/home/node" },
        runtimeIdentity: "uid:1000",
        runtimeUid: 1000,
      });
      // Connection-scoped CLI state lives under the HOME the child inherits.
      expect(env.GOOGLE_WORKSPACE_CLI_CONFIG_DIR).toMatch(/^\/home\/node\/\.cache\/player-one\/gws\/[a-f0-9]{64}$/u);
      expect(env).not.toHaveProperty("PLAYER_ONE_AGENT_CACHE_DIR");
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
        shell: expect.not.objectContaining({ command: "/usr/local/bin/player-one-vault" }),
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
        GOOGLE_WORKSPACE_CLI_TOKEN: "player-one-vault:session-1", // secret-scan-ok: synthetic marker
      },
    });
    runtimeMocks.prepareAgentExecRuntime.mockImplementation(async (input) => {
      const env = await input.augmentEnvironment({
        env: { ...input.env, HOME: "/home/node" },
        runtimeIdentity: "uid:1000",
        runtimeUid: 1000,
      });
      expect(env).toMatchObject({
        GOOGLE_WORKSPACE_CLI_TOKEN: "player-one-vault:session-1", // secret-scan-ok: synthetic marker
      });
      expect(env.GOOGLE_WORKSPACE_CLI_CONFIG_DIR).toMatch(/^\/home\/node\/\.cache\/player-one\/gws\/[a-f0-9]{64}$/u);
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
      provider: "player-one" as const,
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
        GOOGLE_WORKSPACE_CLI_TOKEN: "player-one-vault:session-1", // secret-scan-ok: synthetic marker
      },
    });
    runtimeMocks.prepareAgentExecRuntime.mockImplementation(async (input) => {
      const env = await input.augmentEnvironment({
        env: { ...input.env, HOME: "/home/node" },
        runtimeIdentity: "uid:1000",
        runtimeUid: 1000,
      });
      expect(env).toMatchObject({
        GOOGLE_WORKSPACE_CLI_TOKEN: "player-one-vault:session-1", // secret-scan-ok: synthetic marker
      });
      expect(env.GOOGLE_WORKSPACE_CLI_CONFIG_DIR).toMatch(/^\/home\/node\/\.cache\/player-one\/gws\/[a-f0-9]{64}$/u);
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
        runtimeIdentity: "uid:1000",
      }),
    );
    expect(runtimeMocks.releaseAgentExecVaultUse).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionIds: ["session-1"],
        runtimeIdentity: "uid:1000",
      }),
    );
  });

  it("asks for Gmail settings on a filter change and surfaces its refusal before anything spawns", async () => {
    const { PlatformRefusalError, isThrownPlatformRefusal } = await import("./tools/tool-refusal.js");
    const connectionRef = {
      source: "connection" as const,
      provider: "player-one" as const,
      adapter: "google-workspace",
      id: "item-1",
    };
    runtimeMocks.prepareConnectionUse.mockRejectedValue(
      new PlatformRefusalError("Gmail settings: filters and vacation reply is not turned on for this connection"),
    );
    runtimeMocks.prepareAgentExecRuntime.mockImplementation(async (input) => {
      await input.augmentEnvironment({
        env: { ...input.env, HOME: "/home/node" },
        runtimeIdentity: "uid:1000",
        runtimeUid: 1000,
      });
      throw new Error("the command must not reach the runtime");
    });
    const tool = createExecTool(
      {
        host: "gateway",
        security: "full",
        ask: "off",
        agentId: "main",
        sessionKey: "agent:main:test:gmail-filter",
        cwd: process.cwd(),
        allowBackground: false,
      },
      {
        getConnectionRuntime: () => ({ prepareUse: runtimeMocks.prepareConnectionUse }) as never,
        getSessionProjectId: () => "project-a",
      },
    );

    const failure = await tool
      .execute("runtime-gmail-filter", {
        command: `gws gmail users settings filters create --params '{"userId":"me"}' --json '{"criteria":{"query":"list:newsletters"},"action":{"removeLabelIds":["INBOX"]}}'`,
        connectionRef,
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(isThrownPlatformRefusal(failure)).toBe(true);
    expect((failure as Error).message).toContain("Gmail settings: filters and vacation reply is not turned on");
    expect(runtimeMocks.prepareConnectionUse).toHaveBeenCalledWith(
      expect.objectContaining({ connectionRef, capability: "gmail-settings", access: "readwrite" }),
    );
    expect(runtimeMocks.prepareAgentExecVaultUse).not.toHaveBeenCalled();
  });

  it("fails before command spawn when a structured Vault binding cannot open", async () => {
    runtimeMocks.prepareAgentExecVaultUse.mockRejectedValue(new Error("binding preflight failed"));
    runtimeMocks.prepareAgentExecRuntime.mockImplementation(async (input) => {
      expect(input.augmentEnvironment).toBeTypeOf("function");
      await input.augmentEnvironment!({
        env: input.env,
        runtimeIdentity: "uid:1000",
        runtimeUid: 1000,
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

  it("defaults an approved binding to the local gateway runtime through the launcher", async () => {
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
    ).rejects.toThrow("runtime sentinel");
    expect(runtimeMocks.prepareAgentExecRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        shell: {
          command: "/usr/local/bin/player-one-vault",
          args: expect.arrayContaining(["use", "--"]),
        },
      }),
    );
  });

  it("prepares immutable command refs without a model-supplied binding ID", async () => {
    const command = "player-one-vault tool --password vault:{item-1}";
    runtimeMocks.findVaultCommandRefs.mockReturnValue(["item-1"]);
    runtimeMocks.prepareAgentExecVaultReferenceUse.mockResolvedValue({
      bindingId: "binding-1",
      sessionId: "session-1",
      bindingIds: ["binding-1"],
      sessionIds: ["session-1"],
      environment: { PLAYER_ONE_VAULT_REF_CAPABILITIES: "opaque-map" },
    });
    runtimeMocks.prepareAgentExecRuntime.mockImplementation(async (input) => {
      const env = await input.augmentEnvironment({
        env: input.env,
        runtimeIdentity: "uid:1000",
        runtimeUid: 1000,
      });
      expect(env.PLAYER_ONE_VAULT_REF_CAPABILITIES).toBe("opaque-map");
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
        shell: expect.not.objectContaining({ command: "/usr/local/bin/player-one-vault" }),
      }),
    );
    expect(runtimeMocks.prepareAgentExecVaultReferenceUse).toHaveBeenCalledWith(
      expect.objectContaining({
        itemIds: ["item-1"],
        command,
        agentId: "worker-a",
        runtimeIdentity: "uid:1000",
      }),
    );
    expect(runtimeMocks.prepareAgentExecVaultUse).not.toHaveBeenCalled();
  });

  it("refuses a loop that fills in its Vault reference before the runtime is prepared", async () => {
    const tool = createExecTool({
      host: "gateway",
      security: "full",
      ask: "off",
      agentId: "worker-a",
      sessionKey: "agent:worker-a:test:vault-loop",
      cwd: process.cwd(),
      allowBackground: false,
    });

    await expect(
      tool.execute("runtime-vault-loop", {
        command: "for ref in a b; do player-one-vault file KC=vault:$ref -- cat; done",
      }),
    ).rejects.toThrow("is filled in by the shell");
    expect(runtimeMocks.prepareAgentExecRuntime).not.toHaveBeenCalled();
  });

  it("reads a command under the pre-rename launcher as one under player-one-vault", async () => {
    // A note written before the rename, as mai's main agent kept it:
    // `easy-vault env GROQ_API_KEY='vault:{id}' groq-transcribe <file>`. The
    // old binary is gone, and the launcher is how the gateway finds the
    // mediated segment, so the real finder must see this build's name.
    const { findVaultCommandRefs } =
      await vi.importActual<typeof import("../vault/agent-exec-use.js")>("../vault/agent-exec-use.js");
    runtimeMocks.findVaultCommandRefs.mockImplementation((command?: string) => findVaultCommandRefs(command ?? ""));
    const stored = "easy-vault env GROQ_API_KEY='vault:{item-1}' groq-transcribe in.ogg";
    const current = "player-one-vault env GROQ_API_KEY='vault:{item-1}' groq-transcribe in.ogg";
    expect(findVaultCommandRefs(stored)).toEqual([]);
    runtimeMocks.prepareAgentExecVaultReferenceUse.mockResolvedValue({
      bindingId: "binding-1",
      sessionId: "session-1",
      bindingIds: ["binding-1"],
      sessionIds: ["session-1"],
      environment: { PLAYER_ONE_VAULT_REF_CAPABILITIES: "opaque-map" },
    });
    runtimeMocks.prepareAgentExecRuntime.mockImplementation(async (input) => {
      expect(input.command).toBe(current);
      const env = await input.augmentEnvironment({
        env: input.env,
        runtimeIdentity: "uid:1000",
        runtimeUid: 1000,
      });
      expect(env.PLAYER_ONE_VAULT_REF_CAPABILITIES).toBe("opaque-map");
      throw new Error("prepared legacy launcher sentinel");
    });
    const tool = createExecTool({
      host: "gateway",
      security: "full",
      ask: "off",
      agentId: "worker-a",
      sessionKey: "agent:worker-a:test:legacy-launcher",
      cwd: process.cwd(),
      allowBackground: false,
    });

    await expect(tool.execute("runtime-legacy-launcher", { command: stored })).rejects.toThrow(
      "prepared legacy launcher sentinel",
    );
    expect(runtimeMocks.prepareAgentExecVaultReferenceUse).toHaveBeenCalledWith(
      expect.objectContaining({ itemIds: ["item-1"], command: current, agentId: "worker-a" }),
    );
  });

  it("routes elevated gateway execution through the same runtime preparation", async () => {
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
    ).rejects.toThrow("runtime sentinel");
    expect(runtimeMocks.prepareAgentExecRuntime).toHaveBeenCalledOnce();
  });

  it("prepares the runtime even when the trusted workspace is absent", async () => {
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
    ).rejects.toThrow("runtime sentinel");
    expect(runtimeMocks.prepareAgentExecRuntime).toHaveBeenCalledOnce();
  });

  /**
   * #883, the case it was built for: a Gmail attachment through a connected
   * `gws`. The file must hold what the launcher emits -- the same bytes the
   * result would have shown, scrubbed the same way -- and never the child's
   * raw stdout. A stand-in launcher scrubs a marker from what it relays, so a
   * file written anywhere past it (a redirect inside the launched shell, say)
   * would still hold the marker.
   */
  it.skipIf(process.platform === "win32")(
    "saves a connected command's stdout to a workspace file as the launcher emits it, scrubbed as inline output is",
    async () => {
      const secret = "SECRET-MARKER-7f3a"; // secret-scan-ok: synthetic marker
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "exec-gws-output-file-")));
      const workspace = path.join(root, "workspace");
      const tools = path.join(root, "tools");
      fs.mkdirSync(workspace);
      fs.mkdirSync(tools);
      try {
        const data = randomBytes(300_000).toString("base64url");
        const body = `{\n  "data": "${data}",\n  "size": 300000,\n  "note": "${secret}"\n}\n`;
        const scrubbed = body.replace(secret, "[redacted]");
        fs.writeFileSync(path.join(root, "answer.json"), body);
        fs.writeFileSync(path.join(tools, "gws"), `#!/bin/sh\ncat '${path.join(root, "answer.json")}'\n`, {
          mode: 0o755,
        });
        const launcher = path.join(tools, "player-one-vault");
        fs.writeFileSync(
          launcher,
          `#!/bin/sh\n# Stand-in launcher: drop "use --", run the rest, scrub the marker.\nshift 2\n"$@" | sed 's/${secret}/[redacted]/g'\n`,
          { mode: 0o755 },
        );

        const connectionRef = {
          source: "connection" as const,
          provider: "player-one" as const,
          adapter: "google-workspace",
          id: "item-1",
        };
        runtimeMocks.prepareConnectionUse.mockResolvedValue({
          status: "ready",
          connectionRef,
          bindingId: "binding-1",
          consumer: "google-workspace",
          purpose: "use Gmail read-only through a connected runtime",
        });
        runtimeMocks.prepareAgentExecVaultUse.mockResolvedValue({
          bindingId: "binding-1",
          sessionId: "session-1",
          itemId: "item-1",
          consumer: "google-workspace",
          environment: {
            GOOGLE_WORKSPACE_CLI_TOKEN: "player-one-vault:session-1", // secret-scan-ok: synthetic marker
          },
        });
        runtimeMocks.prepareAgentExecRuntime.mockImplementation(async (input) => {
          const env = await input.augmentEnvironment({
            env: { ...input.env, HOME: "/home/node" },
            runtimeIdentity: "uid:1000",
            runtimeUid: 1000,
          });
          expect(input.shell.command).toBe("/usr/local/bin/player-one-vault");
          return {
            command: input.command,
            argv: [launcher, ...input.shell.args, input.command],
            workdir: input.workdir,
            env: { ...env, PATH: `${tools}:${process.env.PATH ?? ""}` },
            usePty: input.usePty,
          };
        });
        const tool = createExecTool(
          {
            host: "gateway",
            security: "full",
            ask: "off",
            agentId: "worker-a",
            sessionKey: "agent:worker-a:test:gws-output-file",
            cwd: workspace,
            allowBackground: false,
          },
          {
            getConnectionRuntime: () => ({ prepareUse: runtimeMocks.prepareConnectionUse }) as never,
            getSessionProjectId: () => "project-a",
          },
        );
        const command = `gws gmail users messages attachments get --params '{"userId":"me","messageId":"m-1","id":"a-1"}'`;
        type Result = { content: { text?: string }[]; details?: { outputFile?: { path: string; bytes: number } } };
        const shown = (result: Result) => result.content.map((block) => block.text ?? "").join("\n");

        const inline = (await tool.execute("gws-inline", { command, connectionRef })) as Result;
        const saved = (await tool.execute("gws-output-file", {
          command,
          connectionRef,
          outputFile: "attachment.json",
        })) as Result;

        const file = path.join(workspace, "attachment.json");
        // The same stream inline output comes from, scrubbed the same way.
        expect(shown(inline)).toContain("[redacted]");
        expect(shown(inline)).not.toContain(secret);
        expect(fs.readFileSync(file, "utf8")).toBe(scrubbed);
        expect(shown(inline)).toContain(scrubbed.slice(-2_000).trim());
        // The result names the file and its size; the content stays in the file.
        expect(saved.details?.outputFile).toEqual({ path: file, bytes: Buffer.byteLength(scrubbed) });
        expect(shown(saved)).toContain(
          `[stdout saved to ${file}: ${Buffer.byteLength(scrubbed).toLocaleString("en-GB")} bytes`,
        );
        expect(shown(saved)).not.toContain(data.slice(-200));
        expect(shown(saved)).not.toContain(secret);
        expect(runtimeMocks.prepareConnectionUse).toHaveBeenCalledWith(
          expect.objectContaining({ connectionRef, capability: "gmail", access: "readonly" }),
        );
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("keeps XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS for player-one-vault env commands while scrubbing secrets", async () => {
    const prevXdg = process.env.XDG_RUNTIME_DIR;
    const prevDbus = process.env.DBUS_SESSION_BUS_ADDRESS;
    const prevSsh = process.env.SSH_AUTH_SOCK;
    process.env.XDG_RUNTIME_DIR = "/run/user/1000";
    process.env.DBUS_SESSION_BUS_ADDRESS = "unix:path=/run/user/1000/bus";
    process.env.SSH_AUTH_SOCK = "/run/user/1000/agent.sock";
    process.env.LEGACY_COMPAT_API_KEY = "legacy-environment-value"; // secret-scan-ok
    try {
      const command = "player-one-vault env NUGET_TOKEN=vault:{item-1} -- systemd-run --user --scope true";
      runtimeMocks.findVaultCommandRefs.mockReturnValue(["item-1"]);
      runtimeMocks.prepareAgentExecVaultReferenceUse.mockResolvedValue({
        bindingId: "binding-1",
        sessionId: "session-1",
        sessionIds: ["session-1"],
        environment: {
          PLAYER_ONE_VAULT_REF_CAPABILITIES: '{"item-1":"cap-1"}',
        },
      });
      runtimeMocks.prepareAgentExecRuntime.mockImplementation(async (input) => {
        expect(input.env.XDG_RUNTIME_DIR).toBe("/run/user/1000");
        expect(input.env.DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/run/user/1000/bus");
        expect(input.env.LEGACY_COMPAT_API_KEY).toBeUndefined();
        expect(input.env.SSH_AUTH_SOCK).toBeUndefined();
        const env = await input.augmentEnvironment({
          env: input.env,
          runtimeIdentity: "uid:1000",
          runtimeUid: 1000,
        });
        expect(env).toMatchObject({
          XDG_RUNTIME_DIR: "/run/user/1000",
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
          PLAYER_ONE_VAULT_REF_CAPABILITIES: '{"item-1":"cap-1"}',
        });
        throw new Error("prepared vault session-bus sentinel");
      });
      const tool = createExecTool({
        host: "gateway",
        security: "full",
        ask: "off",
        agentId: "worker-a",
        sessionKey: "agent:worker-a:test:vault-bus",
        cwd: process.cwd(),
        allowBackground: false,
      });

      await expect(tool.execute("vault-session-bus", { command })).rejects.toThrow(
        "prepared vault session-bus sentinel",
      );
    } finally {
      if (prevXdg === undefined) {
        delete process.env.XDG_RUNTIME_DIR;
      } else {
        process.env.XDG_RUNTIME_DIR = prevXdg;
      }
      if (prevDbus === undefined) {
        delete process.env.DBUS_SESSION_BUS_ADDRESS;
      } else {
        process.env.DBUS_SESSION_BUS_ADDRESS = prevDbus;
      }
      if (prevSsh === undefined) {
        delete process.env.SSH_AUTH_SOCK;
      } else {
        process.env.SSH_AUTH_SOCK = prevSsh;
      }
    }
  });
});
