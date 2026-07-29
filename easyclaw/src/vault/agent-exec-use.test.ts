import { afterEach, describe, expect, it, vi } from "vitest";
import {
  findVaultCommandRefs,
  findVaultReferenceOccurrences,
  prepareAgentExecVaultConnection,
  prepareAgentExecVaultImport,
  prepareAgentExecVaultReferenceUse,
  prepareAgentExecVaultUse,
  releaseAgentExecVaultUse,
  registerAgentExecVaultConnectionHandler,
  registerAgentExecVaultImportHandler,
  registerAgentExecVaultReleaseHandler,
  registerAgentExecVaultReferenceUseHandler,
  registerAgentExecVaultUseHandler,
  resetAgentExecVaultUseHandlerForTests,
  settleAgentExecVaultUse,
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
    const nativeItemId = "11111111-1111-4111-8111-111111111111";
    expect(
      findVaultCommandRefs(
        "easy-vault tool --password 'vault:{item-1}' --token=vault:{item-2} vault:{item-1}",
      ),
    ).toEqual(["item-1", "item-2"]);
    const bareCommand = `easy-vault env SECRET='vault:${nativeItemId}' command`; // secret-scan-ok: synthetic Vault reference
    expect(findVaultCommandRefs(bareCommand)).toEqual([nativeItemId]);
    const malformedBareCommand = `easy-vault tool vault:${nativeItemId}-suffix`; // secret-scan-ok: synthetic Vault reference
    expect(findVaultCommandRefs(malformedBareCommand)).toEqual([]);
    expect(findVaultCommandRefs("printf '%s' 'vault:{item-1}'")).toEqual([]);
  });

  it("preserves duplicate reference occurrences for command-shape validation", () => {
    expect(
      findVaultReferenceOccurrences("easy-vault tool vault:{item-1}; printf '%s' vault:{item-1}"),
    ).toEqual(["item-1", "item-1"]);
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

  it("closes prepared sessions through the trusted bridge", async () => {
    const handler = vi.fn(async () => undefined);
    const unregister = registerAgentExecVaultReleaseHandler(handler);
    const input = {
      sessionIds: ["session-1", "session-2"],
      agentId: "worker-a",
      sessionKey: "agent:worker-a:test:vault-ref",
      workspaceRoot: "/workspace/worker-a",
      workdir: "/workspace/worker-a",
      runtimeIdentity: "uid:22001",
    };

    await expect(releaseAgentExecVaultUse(input)).resolves.toBeUndefined();
    expect(handler).toHaveBeenCalledWith(input);
    unregister();
    await expect(releaseAgentExecVaultUse(input)).rejects.toThrow(/not registered/i);
  });

  it("keeps authority until process settlement and closes it on success or failure", async () => {
    let resolveProcess!: (value: string) => void;
    const process = new Promise<string>((resolve) => {
      resolveProcess = resolve;
    });
    const cleanup = vi.fn(async () => undefined);
    const settled = settleAgentExecVaultUse(process, cleanup);

    await Promise.resolve();
    expect(cleanup).not.toHaveBeenCalled();
    resolveProcess("done");
    await expect(settled).resolves.toBe("done");
    expect(cleanup).toHaveBeenCalledOnce();

    const failedCleanup = vi.fn(async () => undefined);
    await expect(
      settleAgentExecVaultUse(Promise.reject(new Error("process failed")), failedCleanup),
    ).rejects.toThrow("process failed");
    expect(failedCleanup).toHaveBeenCalledOnce();
  });
});
