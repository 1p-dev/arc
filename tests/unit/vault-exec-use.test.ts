import { describe, expect, it, vi } from "vitest";
import { prepareVaultExecUse } from "../../plugin/src/vault-exec-use";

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
    envAliases: [
      "EXAMPLE_API_KEY",
      "PATH",
      "LD_PRELOAD",
      "EASY_VAULT_CAPABILITY",
      "bad-name",
    ],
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
  runtimeIdentity: "uid:22001",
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
  const broker = { register: vi.fn(async () => undefined) };
  return { opened, service, broker };
}

describe("trusted vault exec bridge", () => {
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
        runtimeIdentity: "uid:22001",
        consumer: binding.consumer,
        purpose: binding.purpose,
      }),
      { bindingId: binding.id },
    );
    expect(broker.register).toHaveBeenCalledTimes(1);
    expect(prepared).toEqual({
      bindingId: binding.id,
      sessionId: "session-1",
      environment: {
        EASY_VAULT_CAPABILITY: "vault-session:test-capability",
        EASY_VAULT_SESSION_ID: "session-1",
        EASY_VAULT_BINDING_ID: binding.id,
        EASY_VAULT_DATA_SOCKET: "/run/easy-vault/data.sock",
        EXAMPLE_API_KEY: "easy-vault:session-1",
      },
    });
    expect(prepared.environment).not.toHaveProperty("PATH");
    expect(prepared.environment).not.toHaveProperty("LD_PRELOAD");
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
      expect.objectContaining({ runtimeIdentity: "uid:22001" }),
      "session-1",
    );
  });
});
