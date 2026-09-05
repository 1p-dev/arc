// A connected command (vault reference, vaultBinding, connectionRef, vaultImport)
// runs under a disjoint secure principal, so it cannot also be elevated. What the
// 0.3.192 shakedown found is that the exclusion was applied to elevation the agent
// never asked for: `defaults.elevated` supplied the mode, and every vault command
// that agent issued was refused with a message about command shape.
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

const VAULT_COMMAND = "easy-vault env API_KEY='vault:{item-1}' -- sh -c 'printf %s \"$API_KEY\" | wc -c'";
const ORDINARY_COMMAND = "node -e \"process.stdout.write('ordinary')\"";

/** The agent config the shakedown ran with: elevation on by default, never asked for per call. */
const ELEVATED_BY_DEFAULT = { enabled: true, allowed: true, defaultLevel: "full" } as const;

const infoLines = (): string[] => runtimeMocks.logInfo.mock.calls.map((call) => String(call[0]));

describe("exec elevation and an isolated connection", () => {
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
    runtimeMocks.prepareAgentExecRuntime.mockRejectedValue(new Error("isolation sentinel"));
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
    await expect(tool.execute("elevated-default", { command: VAULT_COMMAND })).rejects.toThrow("isolation sentinel");
    expect(runtimeMocks.prepareAgentExecRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        command: VAULT_COMMAND,
        agentId: expect.stringMatching(/^vault-secure:/u),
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

    await expect(tool.execute("elevated-default-log", { command: VAULT_COMMAND })).rejects.toThrow(
      "isolation sentinel",
    );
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
      "isolation sentinel",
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
      "isolation sentinel",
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

    await expect(tool.execute("ordinary-elevated", { command: ORDINARY_COMMAND })).rejects.toThrow(
      "isolation sentinel",
    );
    expect(infoLines()).toContainEqual(expect.stringContaining("exec: elevated command"));
    expect(infoLines()).not.toContainEqual(expect.stringContaining("unelevated"));
  });
});
