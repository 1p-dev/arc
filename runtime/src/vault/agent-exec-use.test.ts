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

const WORKSPACE = {
  agentId: "worker-a",
  workspaceRoot: "/workspace/worker-a",
  workdir: "/workspace/worker-a",
  runtimeIdentity: "uid:22001",
};
const USE_INPUT = { ...WORKSPACE, bindingId: "binding-1" };
const REFERENCE_INPUT = {
  ...WORKSPACE,
  mainAgentId: "main",
  itemIds: ["item-1"],
  command: "player-one-vault tool vault:{item-1}",
};
const CONNECTION_INPUT = {
  agentId: WORKSPACE.agentId,
  workspaceRoot: WORKSPACE.workspaceRoot,
  workdir: WORKSPACE.workdir,
  connectionRef: { source: "vault" as const, provider: "player-one" as const, id: "item-1" },
};
const IMPORT_INPUT = { ...WORKSPACE, metadata: { name: "generated-api-key" } };
const RELEASE_INPUT = { ...WORKSPACE, sessionIds: ["session-1"] };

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
      environment: { EXAMPLE_API_KEY: "player-one-vault:session-1" },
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
      environment: { EXAMPLE_API_KEY: "player-one-vault:session-1" },
    });
    expect(handler).toHaveBeenCalledWith(input);
    unregister();
    await expect(prepareAgentExecVaultUse(input)).rejects.toThrow(/not registered/i);
  });

  it("resolves connected-account metadata through its own trusted bridge", async () => {
    const handler = vi.fn(async () => ({ itemId: "item-1", consumer: "google-workspace" }));
    registerAgentExecVaultConnectionHandler(handler);
    const input = {
      connectionRef: { source: "vault" as const, provider: "player-one" as const, id: "item-1" },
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
        PLAYER_ONE_VAULT_IMPORT_URL: "http://127.0.0.1:18789/__jobs__/vault/import",
        PLAYER_ONE_VAULT_IMPORT_CAPABILITY: "agent-import:opaque",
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
      environment: { PLAYER_ONE_VAULT_IMPORT_CAPABILITY: "agent-import:opaque" },
    });
    expect(handler).toHaveBeenCalledWith(input);
    unregister();
    await expect(prepareAgentExecVaultImport(input)).rejects.toThrow(/not registered/i);
  });

  // The five bridges share one generic register helper and one process-global
  // slot object, so a mistake in either lands on all of them at once and stays
  // silent: the consumer only reports that the bridge is not registered.
  it("keeps the live bridge when a superseded registration disposes", async () => {
    const replaced = vi.fn(async () => ({
      bindingId: "binding-1",
      sessionId: "replaced",
      environment: {},
    }));
    const live = vi.fn(async () => ({
      bindingId: "binding-1",
      sessionId: "live",
      environment: {},
    }));
    const disposeReplaced = registerAgentExecVaultUseHandler(replaced);
    registerAgentExecVaultUseHandler(live);

    // A plugin reload disposes the registration it replaced. That must not
    // unregister whoever holds the slot now.
    disposeReplaced();

    await expect(prepareAgentExecVaultUse(USE_INPUT)).resolves.toMatchObject({
      sessionId: "live",
    });
    expect(replaced).not.toHaveBeenCalled();
  });

  it("scopes dispose to its own bridge, not the whole registry", async () => {
    const disposeImport = registerAgentExecVaultImportHandler(async () => ({ environment: {} }));
    registerAgentExecVaultUseHandler(async () => ({
      bindingId: "binding-1",
      sessionId: "session-1",
      environment: {},
    }));

    disposeImport();

    await expect(prepareAgentExecVaultImport(IMPORT_INPUT)).rejects.toThrow(/not registered/i);
    await expect(prepareAgentExecVaultUse(USE_INPUT)).resolves.toMatchObject({
      sessionId: "session-1",
    });
  });

  it("resets every bridge, not only the use handler", async () => {
    registerAgentExecVaultUseHandler(async () => ({
      bindingId: "binding-1",
      sessionId: "session-1",
      environment: {},
    }));
    registerAgentExecVaultReferenceUseHandler(async () => ({
      bindingId: "binding-1",
      sessionId: "session-1",
      environment: {},
    }));
    registerAgentExecVaultConnectionHandler(async () => ({
      itemId: "item-1",
      consumer: "test",
    }));
    registerAgentExecVaultImportHandler(async () => ({ environment: {} }));
    registerAgentExecVaultReleaseHandler(async () => undefined);

    // This file's own afterEach depends on it, and the slots now outlive the
    // module, so a bridge missed here leaks into whatever runs next.
    resetAgentExecVaultUseHandlerForTests();

    await expect(prepareAgentExecVaultUse(USE_INPUT)).rejects.toThrow(/not registered/i);
    await expect(prepareAgentExecVaultReferenceUse(REFERENCE_INPUT)).rejects.toThrow(/not registered/i);
    await expect(prepareAgentExecVaultConnection(CONNECTION_INPUT)).rejects.toThrow(/not registered/i);
    await expect(prepareAgentExecVaultImport(IMPORT_INPUT)).rejects.toThrow(/not registered/i);
    await expect(releaseAgentExecVaultUse(RELEASE_INPUT)).rejects.toThrow(/not registered/i);
  });

  it("finds deduplicated refs only in explicit player-one-vault commands", () => {
    const nativeItemId = "11111111-1111-4111-8111-111111111111";
    expect(
      findVaultCommandRefs("player-one-vault tool --password 'vault:{item-1}' --token=vault:{item-2} vault:{item-1}"),
    ).toEqual(["item-1", "item-2"]);
    const bareCommand = `player-one-vault env SECRET='vault:${nativeItemId}' command`; // secret-scan-ok: synthetic Vault reference
    expect(findVaultCommandRefs(bareCommand)).toEqual([nativeItemId]);
    const malformedBareCommand = `player-one-vault tool vault:${nativeItemId}-suffix`; // secret-scan-ok: synthetic Vault reference
    expect(findVaultCommandRefs(malformedBareCommand)).toEqual([]);
    expect(findVaultCommandRefs("printf '%s' 'vault:{item-1}'")).toEqual([]);
  });

  it("preserves duplicate reference occurrences for command-shape validation", () => {
    expect(findVaultReferenceOccurrences("player-one-vault tool vault:{item-1}; printf '%s' vault:{item-1}")).toEqual([
      "item-1",
      "item-1",
    ]);
  });

  it("prepares command references through a separate trusted bridge", async () => {
    const handler = vi.fn(async () => ({
      bindingId: "binding-1",
      sessionId: "session-1",
      bindingIds: ["binding-1", "binding-2"],
      sessionIds: ["session-1", "session-2"],
      environment: { PLAYER_ONE_VAULT_REF_CAPABILITIES: "opaque-map" },
    }));
    registerAgentExecVaultReferenceUseHandler(handler);
    const input = {
      itemIds: ["item-1", "item-2"],
      command: "player-one-vault tool vault:{item-1} vault:{item-2}",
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
    await expect(settleAgentExecVaultUse(Promise.reject(new Error("process failed")), failedCleanup)).rejects.toThrow(
      "process failed",
    );
    expect(failedCleanup).toHaveBeenCalledOnce();
  });
});
