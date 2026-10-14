// A connected command (vault reference, vaultBinding, connectionRef, vaultImport)
// stays an ordinary local gateway command: elevation forces the gateway-host
// semantics and approvals of an elevated run, and a command carrying broker
// authority must run unelevated. What the 0.3.192 shakedown found is that the
// exclusion was applied to elevation the agent never asked for:
// `defaults.elevated` supplied the mode, and every vault command that agent
// issued was refused with a message about command shape.
//
// These pins hold the two halves apart. Elevation inherited from the agent's
// defaults is dropped and the command runs; elevation asked for on the call is
// still refused, now naming its own cause.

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
  findVaultCommandRefs: vi.fn((): string[] => []),
  logInfo: vi.fn(),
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

vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  logInfo: (...args: unknown[]) => runtimeMocks.logInfo(...args),
}));

const VAULT_COMMAND = "player-one-vault env API_KEY='vault:{item-1}' -- sh -c 'printf %s \"$API_KEY\" | wc -c'";
const ORDINARY_COMMAND = "node -e \"process.stdout.write('ordinary')\"";

/** The agent config the shakedown ran with: elevation on by default, never asked for per call. */
const ELEVATED_BY_DEFAULT = { enabled: true, allowed: true, defaultLevel: "full" } as const;

const infoLines = (): string[] => runtimeMocks.logInfo.mock.calls.map((call) => String(call[0]));

describe("exec elevation and a connected command", () => {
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
    runtimeMocks.findVaultCommandRefs.mockReset();
    runtimeMocks.findVaultCommandRefs.mockReturnValue([]);
    runtimeMocks.logInfo.mockReset();
    // Sentinel: reaching runtime preparation means the command was admitted, and
    // it stops before anything is spawned.
    runtimeMocks.prepareAgentExecRuntime.mockRejectedValue(new Error("runtime sentinel"));
    ({ createExecTool } = await import("./bash-tools.exec.js"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("runs a vault-referencing command when the elevation came only from the agent default", async () => {
    runtimeMocks.findVaultCommandRefs.mockReturnValue(["item-1"]);
    const tool = createExecTool({
      host: "gateway",
      security: "allowlist",
      ask: "off",
      agentId: "worker-a",
      cwd: process.cwd(),
      allowBackground: false,
      elevated: ELEVATED_BY_DEFAULT,
    });

    // No `elevated` key, exactly as the shakedown driver called it.
    await expect(tool.execute("elevated-default", { command: VAULT_COMMAND })).rejects.toThrow("runtime sentinel");
    expect(runtimeMocks.prepareAgentExecRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        command: VAULT_COMMAND,
      }),
    );
  });

  it("says in the log that the inherited elevation did not apply", async () => {
    runtimeMocks.findVaultCommandRefs.mockReturnValue(["item-1"]);
    const tool = createExecTool({
      host: "gateway",
      security: "allowlist",
      ask: "off",
      agentId: "worker-a",
      cwd: process.cwd(),
      allowBackground: false,
      elevated: ELEVATED_BY_DEFAULT,
    });

    await expect(tool.execute("elevated-default-log", { command: VAULT_COMMAND })).rejects.toThrow("runtime sentinel");
    expect(infoLines()).toContainEqual(expect.stringContaining("unelevated"));
    expect(infoLines()).not.toContainEqual(expect.stringContaining("exec: elevated command"));
  });

  it("routes the de-elevated connected command to the gateway host with no host configured", async () => {
    // The realistic tenant shape: no tools.exec.host. Elevation used to force the
    // gateway host outright, so dropping it puts the call through host routing for
    // the first time; the connected default has to land on gateway all the same.
    runtimeMocks.findVaultCommandRefs.mockReturnValue(["item-1"]);
    const tool = createExecTool({
      security: "allowlist",
      ask: "off",
      agentId: "worker-a",
      cwd: process.cwd(),
      allowBackground: false,
      elevated: ELEVATED_BY_DEFAULT,
    });

    await expect(tool.execute("elevated-default-route", { command: VAULT_COMMAND })).rejects.toThrow(
      "runtime sentinel",
    );
    expect(runtimeMocks.prepareAgentExecRuntime).toHaveBeenCalledOnce();
  });

  it("keeps running a connected command that explicitly opted out of elevation", async () => {
    // The tenant's workaround. It must keep working.
    runtimeMocks.findVaultCommandRefs.mockReturnValue(["item-1"]);
    const tool = createExecTool({
      host: "gateway",
      security: "allowlist",
      ask: "off",
      agentId: "worker-a",
      cwd: process.cwd(),
      allowBackground: false,
      elevated: ELEVATED_BY_DEFAULT,
    });

    await expect(tool.execute("elevated-false", { command: VAULT_COMMAND, elevated: false })).rejects.toThrow(
      "runtime sentinel",
    );
    expect(runtimeMocks.prepareAgentExecRuntime).toHaveBeenCalledOnce();
  });

  it("refuses an explicitly elevated connected command and names elevation as the cause", async () => {
    runtimeMocks.findVaultCommandRefs.mockReturnValue(["item-1"]);
    const tool = createExecTool({
      host: "gateway",
      security: "allowlist",
      ask: "off",
      agentId: "worker-a",
      cwd: process.cwd(),
      allowBackground: false,
      elevated: ELEVATED_BY_DEFAULT,
    });

    await expect(tool.execute("elevated-explicit", { command: VAULT_COMMAND, elevated: true })).rejects.toThrow(
      /elevated: true/u,
    );
    await expect(tool.execute("elevated-explicit", { command: VAULT_COMMAND, elevated: true })).rejects.toThrow(
      /unelevated/u,
    );
    expect(runtimeMocks.prepareAgentExecRuntime).not.toHaveBeenCalled();
  });

  it("leaves the agent default in force for an ordinary command", async () => {
    // The control: the drop is scoped to a connected command. Without a vault
    // reference the same tool still elevates from its default.
    const tool = createExecTool({
      host: "gateway",
      security: "allowlist",
      ask: "off",
      agentId: "worker-a",
      cwd: process.cwd(),
      allowBackground: false,
      elevated: ELEVATED_BY_DEFAULT,
    });

    await expect(tool.execute("ordinary-elevated", { command: ORDINARY_COMMAND })).rejects.toThrow("runtime sentinel");
    expect(infoLines()).toContainEqual(expect.stringContaining("exec: elevated command"));
    expect(infoLines()).not.toContainEqual(expect.stringContaining("unelevated"));
  });

  it("tells a run that resolved no elevation that the run is why, not the config (N1)", async () => {
    // The v0.3.193 flip, through the real tool. `elevated` is OPTIONAL on
    // ExecToolDefaults, and commands/agent.ts -- the live handler for the agent
    // RPC, the CLI, HTTP ingress and the plugin SDK -- and the scheduled runner
    // both build a run without it. Reaching exec that way used to answer
    // `Failing gates: enabled (tools.elevated.enabled / ...)`, two keys that
    // were set correctly on the instance, which is why the shakedown could not
    // diagnose the same session answering two ways minutes apart.
    const tool = createExecTool({
      host: "gateway",
      security: "allowlist",
      ask: "off",
      agentId: "worker-a",
      cwd: process.cwd(),
      allowBackground: false,
      messageProvider: "webchat",
      sessionKey: "agent:main:dashboard:23ddf091",
      // No `elevated` -- the run resolved none.
    });

    await expect(tool.execute("unresolved-elevated", { command: ORDINARY_COMMAND, elevated: true })).rejects.toThrow(
      /Failing gates: unresolved/u,
    );
    await expect(tool.execute("unresolved-elevated", { command: ORDINARY_COMMAND, elevated: true })).rejects.toThrow(
      /Context: provider=webchat session=agent:main:dashboard:23ddf091/u,
    );
    await expect(
      tool.execute("unresolved-elevated", { command: ORDINARY_COMMAND, elevated: true }),
    ).rejects.not.toThrow(/tools\.elevated\.enabled/u);
    expect(runtimeMocks.prepareAgentExecRuntime).not.toHaveBeenCalled();
  });

  it("runs unelevated, and silently, on that same unresolved run when nothing asked (N1)", async () => {
    // The other half of the flip, and the reason it fails closed safely: with
    // no elevation resolved there is no inherited default to apply, so an
    // ordinary command runs unelevated with no refusal and no elevated log line.
    //
    // The allowlist refusal IS the proof: the sibling test above, whose run
    // resolved `defaultLevel: "full"`, reaches the runtime sentinel because
    // elevation forces security to full and bypasses the allowlist. The same
    // command on an unresolved run is stopped by the allowlist instead.
    const tool = createExecTool({
      host: "gateway",
      security: "allowlist",
      ask: "off",
      agentId: "worker-a",
      cwd: process.cwd(),
      allowBackground: false,
    });

    await expect(tool.execute("unresolved-plain", { command: ORDINARY_COMMAND })).rejects.toThrow(/allowlist/u);
    await expect(tool.execute("unresolved-plain", { command: ORDINARY_COMMAND })).rejects.not.toThrow(/elevated/u);
    expect(infoLines()).not.toContainEqual(expect.stringContaining("exec: elevated command"));
  });
});
