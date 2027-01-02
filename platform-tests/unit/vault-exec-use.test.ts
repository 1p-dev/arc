import { describe, expect, it, vi } from "vitest";
import { VaultAccessDeniedError } from "../../runtime/src/vault/service.js";
import {
  COMMAND_EXEC_ABSOLUTE_TIMEOUT_MS,
  COMMAND_EXEC_IDLE_TIMEOUT_MS,
  prepareVaultExecConnection,
  prepareVaultExecImport,
  prepareVaultExecReferenceSecrets,
  prepareVaultExecReferenceUse,
  prepareVaultExecUse,
  releaseVaultExecUse,
} from "../../runtime/src/vault/exec-use.js";

const binding = {
  id: "binding-1",
  itemId: "item-1",
  consumer: "provider:test",
  purpose: "send an approved request",
  policy: {
    protocol: "http" as const,
    transport: "proxy" as const,
    scheme: "https" as const,
    host: "api.example.test",
    port: 443,
    methods: ["POST"],
    pathPrefixes: ["/v1/"],
    injection: { type: "bearer" as const },
    envAliases: ["EXAMPLE_API_KEY", "PATH", "LD_PRELOAD", "PLAYER_ONE_VAULT_CAPABILITY", "bad-name"],
    allowPrivateNetwork: false,
    allowSameOriginRedirects: false,
    maxRequestBytes: 1024,
    maxResponseBytes: 4096,
    responseMode: "full" as const,
  },
};

const input = {
  bindingId: binding.id,
  agentId: "worker-a",
  sessionKey: "agent:worker-a:test:vault",
  workspaceRoot: "/workspace/worker-a",
  workdir: "/workspace/worker-a",
  runtimeIdentity: "uid:1000",
};

function fixture() {
  const opened = {
    capability: "vault-session:test-capability", // secret-scan-ok: synthetic opaque authority
    binding,
    session: {
      id: "session-1",
      bindingId: binding.id,
      itemId: binding.itemId,
    },
  };
  const service = {
    getAvailableUseBinding: vi.fn(async () => binding),
    openUseSession: vi.fn(async () => opened),
    releaseUseSession: vi.fn(() => true),
  };
  const broker = {
    register: vi.fn(async () => undefined),
    revoke: vi.fn(async () => 1),
  };
  return { opened, service, broker };
}

describe("trusted vault exec bridge", () => {
  it("prepares a one-use loopback import bound to the gateway's runtime identity", async () => {
    const begin = vi.fn(() => ({
      capability: "agent-import:test-capability-0123456789", // secret-scan-ok: synthetic one-use capability
      captureId: "capture-1",
      expiresAt: 2_000,
      maxBytes: 1024 * 1024,
    }));

    await expect(
      prepareVaultExecImport(
        {
          metadata: { name: "generated-api-key", kind: "api-key", aliases: ["OLD_API_KEY"] },
          agentId: "worker-a",
          sessionKey: "agent:worker-a:test:vault-import",
          workspaceRoot: "/workspace/worker-a",
          workdir: "/workspace/worker-a",
          runtimeIdentity: "uid:1000",
        },
        { importStore: { begin }, gatewayPort: 19001 },
      ),
    ).resolves.toEqual({
      environment: {
        PLAYER_ONE_VAULT_IMPORT_URL: "http://127.0.0.1:19001/__jobs__/vault/import",
        PLAYER_ONE_VAULT_IMPORT_CAPABILITY: "agent-import:test-capability-0123456789",
      },
    });
    expect(begin).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeIdentity: "uid:1000",
        metadata: expect.objectContaining({ name: "generated-api-key", kind: "api-key" }),
        context: expect.objectContaining({
          principalType: "agent",
          principalId: "worker-a",
          runtimeIdentity: "uid:1000",
        }),
      }),
    );
  });

  it("opens the approved binding and exposes only broker authority plus harmless aliases", async () => {
    const { service, broker } = fixture();

    const prepared = await prepareVaultExecUse(input, {
      getService: async () => service as any,
      broker: broker as any,
    });

    expect(service.getAvailableUseBinding).toHaveBeenCalledWith(
      expect.objectContaining({ principalId: "worker-a" }),
      binding.id,
    );
    expect(service.openUseSession).toHaveBeenCalledWith(
      expect.objectContaining({
        principalId: "worker-a",
        runtimeIdentity: "uid:1000",
        consumer: binding.consumer,
        purpose: binding.purpose,
      }),
      { bindingId: binding.id },
    );
    expect(broker.register).toHaveBeenCalledTimes(1);
    expect(prepared).toEqual({
      bindingId: binding.id,
      sessionId: "session-1",
      itemId: binding.itemId,
      consumer: binding.consumer,
      environment: {
        PLAYER_ONE_VAULT_CAPABILITY: "vault-session:test-capability",
        PLAYER_ONE_VAULT_SESSION_ID: "session-1",
        PLAYER_ONE_VAULT_BINDING_ID: binding.id,
        PLAYER_ONE_VAULT_DATA_SOCKET: "/run/player-one-vault/data.sock",
        EXAMPLE_API_KEY: "player-one-vault:session-1",
      },
    });
    expect(prepared.environment).not.toHaveProperty("PATH");
    expect(prepared.environment).not.toHaveProperty("LD_PRELOAD");
  });

  it("validates an accessible Google Workspace connection without opening material", async () => {
    const service = {
      checkItemAccess: vi.fn(async () => ({
        allowed: true,
        item: {
          id: "item-1",
          kind: "oauth-bundle",
          tags: ["google-workspace", "oauth"],
          provenance: { provider: "google-workspace" },
        },
      })),
    };

    await expect(
      prepareVaultExecConnection(
        {
          connectionRef: { source: "vault", provider: "player-one", id: "item-1" },
          agentId: "worker-a",
          sessionKey: "agent:worker-a:test:gws-connection",
          workspaceRoot: "/workspace/worker-a",
          workdir: "/workspace/worker-a",
        },
        { getService: async () => service as any },
      ),
    ).resolves.toEqual({ itemId: "item-1", consumer: "google-workspace" });
    expect(service.checkItemAccess).toHaveBeenCalledWith(
      expect.objectContaining({ principalId: "worker-a", consumer: "google-workspace" }),
      { itemId: "item-1", mode: "use" },
    );
  });

  it("fails clearly when the selected connection is inaccessible or not Google Workspace", async () => {
    const deniedService = {
      checkItemAccess: vi.fn(async () => ({
        allowed: false,
        item: { id: "item-1" },
      })),
    };
    const wrongService = {
      checkItemAccess: vi.fn(async () => ({
        allowed: true,
        item: {
          id: "item-1",
          kind: "oauth-bundle",
          tags: ["another-provider"],
          provenance: { provider: "another-provider" },
        },
      })),
    };
    const input = {
      connectionRef: { source: "vault" as const, provider: "player-one" as const, id: "item-1" },
      agentId: "worker-a",
      sessionKey: "agent:worker-a:test:gws-connection-error",
      workspaceRoot: "/workspace/worker-a",
      workdir: "/workspace/worker-a",
    };

    await expect(
      prepareVaultExecConnection(input, { getService: async () => deniedService as any }),
    ).rejects.toThrow(/Restore access to the same Vault item/u);
    await expect(
      prepareVaultExecConnection(input, { getService: async () => wrongService as any }),
    ).rejects.toThrow(/not a connected Google Workspace OAuth bundle/u);
  });

  it("releases the gateway session when broker registration fails", async () => {
    const { service, broker } = fixture();
    broker.register.mockRejectedValueOnce(new Error("broker unavailable"));

    await expect(
      prepareVaultExecUse(input, {
        getService: async () => service as any,
        broker: broker as any,
      }),
    ).rejects.toThrow("broker unavailable");
    expect(service.releaseUseSession).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeIdentity: "uid:1000" }),
      "session-1",
    );
  });

  it("closes every process-owned session locally and in the broker", async () => {
    const { service, broker } = fixture();

    await releaseVaultExecUse(
      {
        sessionIds: ["session-1", "session-2", "session-1"],
        agentId: "worker-a",
        sessionKey: "agent:worker-a:test:vault",
        workspaceRoot: "/workspace/worker-a",
        workdir: "/workspace/worker-a",
        runtimeIdentity: "uid:1000",
      },
      {
        getService: async () => service as any,
        broker: broker as any,
      },
    );

    expect(service.releaseUseSession).toHaveBeenCalledTimes(2);
    expect(service.releaseUseSession).toHaveBeenCalledWith(
      expect.objectContaining({
        principalId: "worker-a",
        runtimeIdentity: "uid:1000",
      }),
      "session-1",
    );
    expect(broker.revoke).toHaveBeenCalledWith("session", "session-1");
    expect(broker.revoke).toHaveBeenCalledWith("session", "session-2");
  });

  it("opens command-use bindings by immutable item ref and prepares an internal capability map", async () => {
    const commandBinding = {
      ...binding,
      id: "command-binding-1",
      consumer: "exec",
      purpose: "run agent-authored commands with vault references",
      policy: { protocol: "command" as const },
    };
    const service = {
      checkItemAccess: vi.fn(async () => ({
        allowed: true,
        item: { id: "item-1", title: "Example password", kind: "password", tags: [], aliases: [] },
      })),
      requestUse: vi.fn(async () => ({ status: "already-granted", binding: commandBinding })),
      openUseSession: vi.fn(async () => ({
        capability: "opaque-command-capability", // secret-scan-ok: synthetic authority
        binding: commandBinding,
        session: { id: "command-session-1", itemId: "item-1" },
      })),
      releaseUseSession: vi.fn(() => true),
    };
    const broker = {
      register: vi.fn(async () => undefined),
      revoke: vi.fn(async () => 1),
    };
    const prepared = await prepareVaultExecReferenceUse(
      {
        itemIds: ["item-1"],
        command: "player-one-vault tool --password vault:{item-1}",
        agentId: "worker-a",
        mainAgentId: "main",
        sessionKey: "agent:worker-a:test:vault-command",
        workspaceRoot: "/workspace/worker-a",
        workdir: "/workspace/worker-a",
        runtimeIdentity: "uid:1000",
      },
      {
        getService: async () => service as any,
        broker: broker as any,
      },
    );

    expect(service.requestUse).toHaveBeenCalledWith(
      expect.objectContaining({ consumer: "exec", principalId: "worker-a" }),
      {
        itemId: "item-1",
        policy: { protocol: "command" },
        idleTimeoutMs: COMMAND_EXEC_IDLE_TIMEOUT_MS,
        absoluteTimeoutMs: COMMAND_EXEC_ABSOLUTE_TIMEOUT_MS,
      },
    );
    expect(broker.register).toHaveBeenCalledOnce();
    expect(JSON.parse(prepared.environment.PLAYER_ONE_VAULT_REF_CAPABILITIES)).toEqual({
      "item-1": "opaque-command-capability",
    });
    expect(prepared).toMatchObject({
      bindingIds: ["command-binding-1"],
      sessionIds: ["command-session-1"],
    });
  });

  it("stops with durable-access guidance when command use is not granted", async () => {
    const service = {
      checkItemAccess: vi.fn(async () => ({
        allowed: false,
        item: { id: "item-1", title: "Example password", kind: "password", tags: [], aliases: [] },
      })),
      requestUse: vi.fn(),
      openUseSession: vi.fn(),
    };
    const broker = { register: vi.fn(), revoke: vi.fn() };

    await expect(
      prepareVaultExecReferenceUse(
        {
          itemIds: ["item-1"],
          command: "player-one-vault tool --password vault:{item-1}",
          agentId: "worker-a",
          mainAgentId: "owner",
          sessionKey: "agent:worker-a:test:vault-command-pending",
          workspaceRoot: "/workspace/worker-a",
          workdir: "/workspace/worker-a",
          runtimeIdentity: "uid:1000",
        },
        {
          getService: async () => service as any,
          broker: broker as any,
        },
      ),
    ).rejects.toThrow(/request durable access with oc_vault/i);
    expect(service.requestUse).not.toHaveBeenCalled();
    expect(service.openUseSession).not.toHaveBeenCalled();
  });

  it("uses the same guidance when the item is not discoverable", async () => {
    const service = {
      checkItemAccess: vi.fn(async () => {
        throw new VaultAccessDeniedError();
      }),
      requestUse: vi.fn(),
      openUseSession: vi.fn(),
    };

    await expect(
      prepareVaultExecReferenceUse(
        {
          itemIds: ["item-1"],
          command: "player-one-vault tool --password vault:{item-1}",
          agentId: "worker-a",
          mainAgentId: "main",
          sessionKey: "agent:worker-a:test:vault-command-hidden",
          workspaceRoot: "/workspace/worker-a",
          workdir: "/workspace/worker-a",
          runtimeIdentity: "uid:1000",
        },
        { getService: async () => service as any, broker: { register: vi.fn(), revoke: vi.fn() } },
      ),
    ).rejects.toThrow(/ask Main to search all projects/i);
    expect(service.requestUse).not.toHaveBeenCalled();
  });
});

/**
 * The grant gate the launcher path and the Sidekick path share.
 *
 * `prepareVaultExecReferenceUse` above and `prepareVaultExecReferenceSecrets`
 * below ask the same question of the service -- is every referenced item
 * granted to this caller for use -- through one extracted helper, so these
 * cases exist to prove the launcher path did not change when the second caller
 * arrived, and that the second caller stops in exactly the same places.
 */
describe("command reference gate, shared by both exec paths", () => {
  const commandBinding = {
    ...binding,
    id: "command-binding-1",
    consumer: "exec",
    purpose: "run agent-authored commands with vault references",
    policy: { protocol: "command" as const },
  };

  function grantedService(material = Buffer.from("s3cret-value", "utf8")) {
    return {
      checkItemAccess: vi.fn(async () => ({
        allowed: true,
        item: { id: "item-1", title: "Example password", kind: "password", tags: [], aliases: [] },
      })),
      requestUse: vi.fn(async () => ({ status: "already-granted", binding: commandBinding })),
      openUseSession: vi.fn(async () => ({
        capability: "opaque-command-capability", // secret-scan-ok: synthetic authority
        binding: commandBinding,
        session: { id: "command-session-1", itemId: "item-1" },
      })),
      authorizeUseSession: vi.fn(async () => ({
        binding: commandBinding,
        session: { id: "command-session-1", itemId: "item-1" },
        material,
      })),
      releaseUseSession: vi.fn(() => true),
    };
  }

  const referenceInput = {
    itemIds: ["item-1"],
    command: "player-one-vault tool --password vault:{item-1}",
    agentId: "worker-a",
    mainAgentId: "main",
    sessionKey: "agent:worker-a:test:vault-command",
    workspaceRoot: "/workspace/worker-a",
    workdir: "/workspace/worker-a",
    runtimeIdentity: "uid:1000",
  };

  const secretsInput = {
    itemIds: ["item-1"],
    agentId: "worker-a",
    sessionKey: "agent:worker-a:test:vault-command",
    workspaceRoot: "/workspace/worker-a",
    runtimeIdentity: "sidekick-node:sidekick-1",
  };

  it("keeps the launcher path's guard on an empty or oversized reference list", async () => {
    const service = grantedService();
    const deps = { getService: async () => service as any, broker: { register: vi.fn(), revoke: vi.fn() } as any };

    await expect(prepareVaultExecReferenceUse({ ...referenceInput, itemIds: [] }, deps)).rejects.toThrow(
      "player-one-vault command references are invalid",
    );
    await expect(
      prepareVaultExecReferenceUse(
        { ...referenceInput, itemIds: Array.from({ length: 33 }, (_, index) => `item-${index}`) },
        deps,
      ),
    ).rejects.toThrow("player-one-vault command references are invalid");
    expect(service.checkItemAccess).not.toHaveBeenCalled();
  });

  it("resolves values for a paired computer through the same binding, and never through the broker", async () => {
    const service = grantedService();
    const broker = { register: vi.fn(), revoke: vi.fn() };

    const prepared = await prepareVaultExecReferenceSecrets(secretsInput, {
      getService: async () => service as any,
      broker: broker as any,
    });

    expect(service.requestUse).toHaveBeenCalledWith(
      expect.objectContaining({ consumer: "exec", principalId: "worker-a" }),
      { itemId: "item-1", policy: { protocol: "command" } },
    );
    expect(service.openUseSession).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeIdentity: "sidekick-node:sidekick-1" }),
      { bindingId: "command-binding-1" },
    );
    expect(service.authorizeUseSession).toHaveBeenCalledOnce();
    // The launcher path registers the session with the broker so `player-one-vault`
    // can fetch material inside the child. There is no launcher here.
    expect(broker.register).not.toHaveBeenCalled();
    expect(prepared.sessionIds).toEqual(["command-session-1"]);
    expect(prepared.values.get("item-1")).toBe("s3cret-value");
  });

  it("stops with the same durable-access guidance on the paired-computer path", async () => {
    const service = {
      checkItemAccess: vi.fn(async () => ({
        allowed: false,
        item: { id: "item-1", title: "Example password", kind: "password", tags: [], aliases: [] },
      })),
      requestUse: vi.fn(),
      openUseSession: vi.fn(),
      authorizeUseSession: vi.fn(),
      releaseUseSession: vi.fn(),
    };

    await expect(
      prepareVaultExecReferenceSecrets(secretsInput, {
        getService: async () => service as any,
        broker: { register: vi.fn(), revoke: vi.fn() } as any,
      }),
    ).rejects.toThrow(/request durable access with oc_vault/i);
    expect(service.openUseSession).not.toHaveBeenCalled();
  });

  it("refuses material that is not text rather than sending a mangled credential", async () => {
    const service = grantedService(Buffer.from([0xff, 0xfe, 0x00]));

    await expect(
      prepareVaultExecReferenceSecrets(secretsInput, {
        getService: async () => service as any,
        broker: { register: vi.fn(), revoke: vi.fn() } as any,
      }),
    ).rejects.toThrow(/is not text/);
    // The session it had already opened is closed on the way out.
    expect(service.releaseUseSession).toHaveBeenCalledWith(expect.anything(), "command-session-1");
  });
});
