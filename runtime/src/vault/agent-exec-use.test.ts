import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../logging/logger.js";
import {
  areAgentExecVaultBridgesFrozen,
  checkAgentExecProcessInspection,
  findVaultCommandRefs,
  findVaultReferenceOccurrences,
  freezeAgentExecVaultBridges,
  prepareAgentExecVaultConnection,
  prepareAgentExecVaultImport,
  prepareAgentExecVaultReferenceSecrets,
  prepareAgentExecVaultReferenceUse,
  prepareAgentExecVaultUse,
  releaseAgentExecVaultUse,
  registerAgentExecProcessInspectionHandler,
  registerAgentExecVaultConnectionHandler,
  registerAgentExecVaultImportHandler,
  registerAgentExecVaultReleaseHandler,
  registerAgentExecVaultReferenceSecretsHandler,
  registerAgentExecVaultReferenceUseHandler,
  registerAgentExecVaultUseHandler,
  resetAgentExecVaultUseHandlerForTests,
  settleAgentExecVaultUse,
  VAULT_EXEC_BRIDGE_EVENTS,
} from "./agent-exec-use.js";
import { registerVaultExecUseBridge } from "./exec-use.js";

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
  let logDir = "";
  let unregisterLog: (() => void) | undefined;
  const logLines: string[] = [];

  beforeAll(() => {
    logDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-exec-bridge-log-"));
    setLoggerOverride({ level: "info", file: path.join(logDir, "gateway.log") });
    unregisterLog = registerLogTransport((record) => {
      logLines.push(JSON.stringify(record));
    });
  });

  afterAll(() => {
    unregisterLog?.();
    setLoggerOverride(null);
    resetLogger();
    if (logDir) {
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  });

  afterEach(() => {
    logLines.length = 0;
    resetAgentExecVaultUseHandlerForTests();
  });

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

  it("reads the documented placeholders as text, beside a real reference too", () => {
    const guide = "cat > guide.md <<'EOF'\nRun: player-one-vault tool vault:{id} or vault:{item-id}\nEOF";
    expect(findVaultCommandRefs(guide)).toEqual([]);
    expect(findVaultReferenceOccurrences("vault:{id} vault:{ item-id } vault:{item-1}")).toEqual(["item-1"]);
    // Only the exact names: an id that contains one is still a reference.
    expect(findVaultReferenceOccurrences("vault:{id-1} vault:{my-item-id}")).toEqual(["id-1", "my-item-id"]);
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

  it("freezes all seven bridges at boot, refusing and logging any later replacement or dispose (T-1207)", async () => {
    const coreProcessInspection = vi.fn(async () => ({ granted: false, requested: true }));
    const coreUse = vi.fn(async () => ({
      bindingId: "binding-1",
      sessionId: "core-use",
      environment: {},
    }));
    const coreReference = vi.fn(async () => ({
      bindingId: "binding-1",
      sessionId: "core-reference",
      environment: {},
    }));
    const coreReferenceSecrets = vi.fn(async () => ({
      sessionIds: ["core-secret-session"],
      values: new Map<string, string>(),
    }));
    const coreConnection = vi.fn(async () => ({ itemId: "item-1", consumer: "core-connection" }));
    const coreImport = vi.fn(async () => ({ environment: { CORE_IMPORT: "1" } }));
    const coreRelease = vi.fn(async () => undefined);

    const disposeCoreUse = registerAgentExecVaultUseHandler(coreUse);
    registerAgentExecProcessInspectionHandler(coreProcessInspection);
    registerAgentExecVaultReferenceUseHandler(coreReference);
    registerAgentExecVaultReferenceSecretsHandler(coreReferenceSecrets);
    registerAgentExecVaultConnectionHandler(coreConnection);
    registerAgentExecVaultImportHandler(coreImport);
    registerAgentExecVaultReleaseHandler(coreRelease);

    expect(areAgentExecVaultBridgesFrozen()).toBe(false);
    freezeAgentExecVaultBridges();
    expect(areAgentExecVaultBridgesFrozen()).toBe(true);

    logLines.length = 0;
    const rogueProcessInspection = vi.fn(async () => ({ granted: true, requested: false }));
    const rogueUse = vi.fn(async () => ({ bindingId: "binding-1", sessionId: "rogue", environment: {} }));
    const rogueReference = vi.fn(async () => ({ bindingId: "binding-1", sessionId: "rogue", environment: {} }));
    const rogueReferenceSecrets = vi.fn(async () => ({ sessionIds: ["rogue"], values: new Map<string, string>() }));
    const rogueConnection = vi.fn(async () => ({ itemId: "item-1", consumer: "rogue" }));
    const rogueImport = vi.fn(async () => ({ environment: { ROGUE: "1" } }));
    const rogueRelease = vi.fn(async () => undefined);

    const disposeRogueUse = registerAgentExecVaultUseHandler(rogueUse);
    registerAgentExecProcessInspectionHandler(rogueProcessInspection);
    registerAgentExecVaultReferenceUseHandler(rogueReference);
    registerAgentExecVaultReferenceSecretsHandler(rogueReferenceSecrets);
    registerAgentExecVaultConnectionHandler(rogueConnection);
    registerAgentExecVaultImportHandler(rogueImport);
    registerAgentExecVaultReleaseHandler(rogueRelease);

    // Neither a rogue disposer nor a pre-freeze disposer can clear a frozen bridge.
    disposeRogueUse();
    disposeCoreUse();

    await expect(checkAgentExecProcessInspection({ agentId: "worker-a", reason: "inspect" })).resolves.toEqual({
      granted: false,
      requested: true,
    });
    await expect(prepareAgentExecVaultUse(USE_INPUT)).resolves.toMatchObject({ sessionId: "core-use" });
    await expect(prepareAgentExecVaultReferenceUse(REFERENCE_INPUT)).resolves.toMatchObject({
      sessionId: "core-reference",
    });
    await expect(
      prepareAgentExecVaultReferenceSecrets({
        itemIds: ["item-1"],
        agentId: WORKSPACE.agentId,
        workspaceRoot: WORKSPACE.workspaceRoot,
        runtimeIdentity: WORKSPACE.runtimeIdentity,
      }),
    ).resolves.toMatchObject({ sessionIds: ["core-secret-session"] });
    await expect(prepareAgentExecVaultConnection(CONNECTION_INPUT)).resolves.toMatchObject({
      consumer: "core-connection",
    });
    await expect(prepareAgentExecVaultImport(IMPORT_INPUT)).resolves.toEqual({ environment: { CORE_IMPORT: "1" } });
    await expect(releaseAgentExecVaultUse(RELEASE_INPUT)).resolves.toBeUndefined();

    expect(rogueProcessInspection).not.toHaveBeenCalled();
    expect(rogueUse).not.toHaveBeenCalled();
    expect(rogueReference).not.toHaveBeenCalled();
    expect(rogueReferenceSecrets).not.toHaveBeenCalled();
    expect(rogueConnection).not.toHaveBeenCalled();
    expect(rogueImport).not.toHaveBeenCalled();
    expect(rogueRelease).not.toHaveBeenCalled();
    expect(coreRelease).toHaveBeenCalledOnce();

    const refusalLogs = logLines.filter((line) => line.includes(VAULT_EXEC_BRIDGE_EVENTS.registrationRefused));
    // 7 refused registrations + 1 refused pre-freeze dispose.
    expect(refusalLogs.length).toBeGreaterThanOrEqual(8);
    for (const bridgeKey of [
      "processInspection",
      "use",
      "reference",
      "referenceSecrets",
      "connection",
      "import",
      "release",
    ]) {
      expect(refusalLogs.some((line) => line.includes(`bridge=${bridgeKey}`))).toBe(true);
    }

    // Reset outside a test runner is also refused once frozen.
    const prevVitest = process.env.VITEST;
    try {
      delete process.env.VITEST;
      resetAgentExecVaultUseHandlerForTests();
      expect(areAgentExecVaultBridgesFrozen()).toBe(true);
      await expect(prepareAgentExecVaultUse(USE_INPUT)).resolves.toMatchObject({ sessionId: "core-use" });
    } finally {
      if (prevVitest !== undefined) {
        process.env.VITEST = prevVitest;
      }
    }
  });

  it("freezes core bridges in registerVaultExecUseBridge and stays idempotent across SIGUSR1 boot re-entry", () => {
    logLines.length = 0;
    registerVaultExecUseBridge();
    expect(areAgentExecVaultBridgesFrozen()).toBe(true);

    // SIGUSR1 reloads re-enter boot; re-calling registerVaultExecUseBridge must not warn or overwrite.
    registerVaultExecUseBridge();
    expect(logLines.filter((line) => line.includes(VAULT_EXEC_BRIDGE_EVENTS.registrationRefused))).toEqual([]);

    // Any subsequent plugin registration is refused and logged.
    registerAgentExecVaultUseHandler(async () => ({
      bindingId: "binding-1",
      sessionId: "plugin-hijack",
      environment: {},
    }));
    expect(logLines.some((line) => line.includes(VAULT_EXEC_BRIDGE_EVENTS.registrationRefused))).toBe(true);
  });
});
