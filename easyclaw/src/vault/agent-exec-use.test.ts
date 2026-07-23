import { afterEach, describe, expect, it, vi } from "vitest";
import {
  findVaultCommandRefs,
  prepareAgentExecVaultConnection,
  prepareAgentExecVaultImport,
  prepareAgentExecVaultReferenceUse,
  prepareAgentExecVaultUse,
  registerAgentExecVaultConnectionHandler,
  registerAgentExecVaultImportHandler,
  registerAgentExecVaultReferenceUseHandler,
  registerAgentExecVaultUseHandler,
  resetAgentExecVaultUseHandlerForTests,
} from "./agent-exec-use.js";

describe("agent exec vault-use bridge", () => {
  afterEach(() => resetAgentExecVaultUseHandlerForTests());

  it("fails closed until the trusted bridge is registered", async () => {
    await expect(
      prepareAgentExecVaultUse({
        bindingId: "binding-1",
        agentId: "worker-a",
        sessionKey: "agent:worker-a:test:vault",
        workspaceRoot: "/workspace/worker-a",
        workdir: "/workspace/worker-a",
        runtimeIdentity: "uid:22001",
      }),
    ).rejects.toThrow(/not registered/i);
  });

  it("returns only broker session metadata and a child environment", async () => {
    const handler = vi.fn(async () => ({
      bindingId: "binding-1",
      sessionId: "session-1",
      environment: { EXAMPLE_API_KEY: "easy-vault:session-1" },
    }));
    const unregister = registerAgentExecVaultUseHandler(handler);
    const input = {
      bindingId: "binding-1",
      agentId: "worker-a",
      sessionKey: "agent:worker-a:test:vault",
      workspaceRoot: "/workspace/worker-a",
      workdir: "/workspace/worker-a",
      runtimeIdentity: "uid:22001",
    };

    await expect(prepareAgentExecVaultUse(input)).resolves.toEqual({
      bindingId: "binding-1",
      sessionId: "session-1",
      environment: { EXAMPLE_API_KEY: "easy-vault:session-1" },
    });
    expect(handler).toHaveBeenCalledWith(input);
    unregister();
    await expect(prepareAgentExecVaultUse(input)).rejects.toThrow(/not registered/i);
  });

  it("resolves connected-account metadata through its own trusted bridge", async () => {
    const handler = vi.fn(async () => ({ itemId: "item-1", consumer: "google-workspace" }));
    registerAgentExecVaultConnectionHandler(handler);
    const input = {
      connectionRef: { source: "vault" as const, provider: "easy" as const, id: "item-1" },
      agentId: "worker-a",
      sessionKey: "agent:worker-a:test:connection",
      workspaceRoot: "/workspace/worker-a",
      workdir: "/workspace/worker-a",
    };

    await expect(prepareAgentExecVaultConnection(input)).resolves.toEqual({
      itemId: "item-1",
      consumer: "google-workspace",
    });
    expect(handler).toHaveBeenCalledWith(input);
  });

  it("prepares a one-use command-output import through its own trusted bridge", async () => {
    const handler = vi.fn(async () => ({
      environment: {
        EASY_VAULT_IMPORT_URL: "http://127.0.0.1:18789/__jobs__/vault/import",
        EASY_VAULT_IMPORT_CAPABILITY: "agent-import:opaque",
      },
    }));
    const unregister = registerAgentExecVaultImportHandler(handler);
    const input = {
      metadata: { name: "generated-api-key", kind: "api-key" as const },
      agentId: "worker-a",
      sessionKey: "agent:worker-a:test:vault-import",
      workspaceRoot: "/workspace/worker-a",
      workdir: "/workspace/worker-a",
      runtimeIdentity: "uid:22001",
    };

    await expect(prepareAgentExecVaultImport(input)).resolves.toMatchObject({
      environment: { EASY_VAULT_IMPORT_CAPABILITY: "agent-import:opaque" },
    });
    expect(handler).toHaveBeenCalledWith(input);
    unregister();
    await expect(prepareAgentExecVaultImport(input)).rejects.toThrow(/not registered/i);
  });

  it("finds deduplicated refs only in explicit easy-vault commands", () => {
    expect(
      findVaultCommandRefs(
        "easy-vault tool --password 'vault:{item-1}' --token=vault:{item-2} vault:{item-1}",
      ),
    ).toEqual(["item-1", "item-2"]);
    expect(findVaultCommandRefs("printf '%s' 'vault:{item-1}'")).toEqual([]);
  });

  it("prepares command references through a separate trusted bridge", async () => {
    const handler = vi.fn(async () => ({
      bindingId: "binding-1",
      sessionId: "session-1",
      bindingIds: ["binding-1", "binding-2"],
      sessionIds: ["session-1", "session-2"],
      environment: { EASY_VAULT_REF_CAPABILITIES: "opaque-map" },
    }));
    registerAgentExecVaultReferenceUseHandler(handler);
    const input = {
      itemIds: ["item-1", "item-2"],
      command: "easy-vault tool vault:{item-1} vault:{item-2}",
      agentId: "worker-a",
      mainAgentId: "main",
      sessionKey: "agent:worker-a:test:vault-ref",
      workspaceRoot: "/workspace/worker-a",
      workdir: "/workspace/worker-a",
      runtimeIdentity: "uid:22001",
    };
    await expect(prepareAgentExecVaultReferenceUse(input)).resolves.toMatchObject({
      sessionIds: ["session-1", "session-2"],
    });
    expect(handler).toHaveBeenCalledWith(input);
  });
});
