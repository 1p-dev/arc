// The headless node host is untouched by the Sidekick work.
//
// A node that declares `system.run` and not `shell.run` still goes through
// `system.run.prepare` and then `system.run` with an argv, and never sends the
// new shell fields. This is the pin for that promise (gateway item 1 of
// private-repo/1p/plans/sidekick/sections/05-full-access.md: "The headless node host path is
// unchanged"), because the two paths now start from the same call.

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  callGatewayTool: vi.fn(),
  listNodes: vi.fn(),
}));

vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: mocks.callGatewayTool,
  readGatewayCallOptions: vi.fn(() => ({})),
}));

vi.mock("./tools/nodes-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tools/nodes-utils.js")>()),
  listNodes: mocks.listNodes,
}));

import { changeMachine } from "../machines/store.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.js";
import { executeNodeHostCommand } from "./bash-tools.exec-host-node.js";
import { createExecTool } from "./bash-tools.exec.js";
import { holdRunTurnOrigin } from "./turn-origin.js";

const HEADLESS = {
  nodeId: "mac-host",
  displayName: "Studio",
  platform: "macos",
  connected: true,
  commands: ["system.run.prepare", "system.run", "system.which"],
};

function params(overrides: Record<string, unknown> = {}) {
  return {
    command: "echo ok",
    workdir: "/workspace/main",
    vaultWorkspaceRoot: "/workspace/main",
    env: {},
    maxOutputBytes: 200_000,
    startRequested: false,
    notifyOnExit: false,
    security: "full" as const,
    ask: "off" as const,
    defaultTimeoutSec: 60,
    approvalRunningNoticeMs: 10_000,
    warnings: [] as string[],
    agentId: "main",
    sessionKey: "agent:main:aa:chat-1",
    ...overrides,
  } as Parameters<typeof executeNodeHostCommand>[0];
}

beforeEach(() => {
  mocks.callGatewayTool.mockReset();
  mocks.listNodes.mockReset();
  resetProcessRegistryForTests();
});

describe("host=node against a headless node host", () => {
  it("still prepares an argv and runs it through system.run", async () => {
    mocks.listNodes.mockResolvedValue([HEADLESS]);
    mocks.callGatewayTool.mockImplementation(async (_method: string, _opts: unknown, args: unknown) => {
      const invoke = args as { command: string };
      if (invoke.command === "system.run.prepare") {
        return {
          payload: {
            plan: {
              argv: ["/bin/sh", "-lc", "echo ok"],
              commandText: "echo ok",
              cwd: "/workspace/main",
              agentId: "main",
              sessionKey: "agent:main:aa:chat-1",
            },
          },
        };
      }
      return { payload: { success: true, exitCode: 0, stdout: "ok\n", stderr: "" } };
    });

    const result = await executeNodeHostCommand(params());
    const commands = mocks.callGatewayTool.mock.calls.map((call) => (call[2] as { command: string }).command);
    expect(commands).toEqual(["system.run.prepare", "system.run"]);
    const prepare = mocks.callGatewayTool.mock.calls[0]?.[2] as { timeoutMs?: number };
    expect(prepare.timeoutMs).toBe(15_000);
    const run = mocks.callGatewayTool.mock.calls.at(-1)?.[2] as { params: Record<string, unknown> };
    expect(run.params.command).toEqual(["/bin/sh", "-lc", "echo ok"]);
    expect(run.params.shellSessionKey).toBeUndefined();
    expect(run.params.secrets).toBeUndefined();
    expect(run.params.mode).toBeUndefined();
    expect(result.content[0].type === "text" && result.content[0].text).toBe("ok\n");
  });

  it("refuses a Vault reference in env, which only a Sidekick computer may take", async () => {
    mocks.listNodes.mockResolvedValue([HEADLESS]);
    await expect(
      executeNodeHostCommand(
        params({
          requestedEnv: { TOKEN: "vault:{k1}" },
          envVaultRefusal: "exec denied: the env parameter does not resolve Vault references, so 'TOKEN' would...",
        }),
      ),
    ).rejects.toThrow(/does not resolve Vault references/);
    expect(mocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("refuses a run_notice reference in env on a headless system.run node", async () => {
    mocks.listNodes.mockResolvedValue([HEADLESS]);
    await expect(
      executeNodeHostCommand(
        params({
          requestedEnv: { RUN_NOTICE_URL: "run_notice:{whk_1}" },
          envRunNoticeRefusal:
            'exec denied: run_notice references in env are only resolved on a paired Sidekick computer (host: "node")',
        }),
      ),
    ).rejects.toThrow(/only resolved on a paired Sidekick computer/);
    expect(mocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("refuses to guess when two node hosts could run the command", async () => {
    mocks.listNodes.mockResolvedValue([HEADLESS, { ...HEADLESS, nodeId: "linux-host", displayName: "Box" }]);
    await expect(executeNodeHostCommand(params())).rejects.toThrow(/Pass node with one of/);
    expect(mocks.callGatewayTool).not.toHaveBeenCalled();
  });
});

describe("host=node against a Sidekick computer", () => {
  it("takes the shell path instead, with no prepare step", async () => {
    mocks.listNodes.mockResolvedValue([
      {
        nodeId: "sidekick-1",
        displayName: "Frank's PC",
        platform: "windows",
        connected: true,
        commands: ["shell.run", "shell.close"],
        caps: ["vault.substitute"],
      },
    ]);
    mocks.callGatewayTool.mockResolvedValue({
      payload: {
        ok: true,
        exitCode: 0,
        timedOut: false,
        stdout: "ok\n",
        stderr: "",
        truncated: { stdout: false, stderr: false },
        totalBytes: { stdout: 3 },
        computer: { name: "Frank's PC", platform: "windows" },
        shell: { name: "pwsh" },
        session: { state: "new", idleTimeoutMs: 1_800_000 },
        substitutedRefs: [],
      },
    });
    const result = await executeNodeHostCommand(params());
    const commands = mocks.callGatewayTool.mock.calls.map((call) => (call[2] as { command: string }).command);
    expect(commands).toEqual(["shell.run"]);
    expect(result.content[0].type === "text" && result.content[0].text).toContain("computer: Frank's PC");
  });

  it("dispatches to a numbered Sidekick computer when named by its shown label", async () => {
    mocks.listNodes.mockResolvedValue([
      {
        nodeId: "sidekick-1",
        displayName: "devbox",
        platform: "linux",
        connected: true,
        commands: ["shell.run", "shell.close"],
        caps: ["sidekick.mode:full-access"],
      },
      {
        nodeId: "sidekick-2",
        displayName: "devbox",
        label: "devbox (2)",
        platform: "linux",
        connected: true,
        commands: ["shell.run", "shell.close"],
        caps: ["sidekick.mode:full-access"],
      },
    ]);
    mocks.callGatewayTool.mockResolvedValue({
      payload: {
        ok: true,
        exitCode: 0,
        timedOut: false,
        stdout: "ok\n",
        stderr: "",
        truncated: { stdout: false, stderr: false },
        totalBytes: { stdout: 3 },
        computer: { name: "devbox", platform: "linux" },
        shell: { name: "bash" },
        session: { state: "new", idleTimeoutMs: 1_800_000 },
        substitutedRefs: [],
      },
    });
    await executeNodeHostCommand(params({ requestedNode: "devbox (2)" }));
    const invoke = mocks.callGatewayTool.mock.calls.at(-1)?.[2] as { nodeId: string; command: string };
    expect(invoke.nodeId).toBe("sidekick-2");
    expect(invoke.command).toBe("shell.run");
  });

  it("resolves a sidekick computer by its machines list name when the node list calls it something else", async () => {
    mocks.listNodes.mockResolvedValue([
      {
        nodeId: "sidekick-9",
        displayName: "workstation1",
        platform: "windows",
        connected: true,
        commands: ["shell.run", "shell.close"],
      },
    ]);
    mocks.callGatewayTool.mockResolvedValue({
      payload: {
        runId: "r-machine-alias",
        status: "exited",
        exitCode: 0,
        stdout: "ok\n",
        stderr: "",
        shell: { name: "bash" },
        session: { state: "new", idleTimeoutMs: 1_800_000 },
        substitutedRefs: [],
      },
    });
    const now = Date.now();
    await changeMachine("frank-pc", () => ({
      write: {
        name: "frank-pc",
        kind: "sidekick",
        nodeId: "sidekick-9",
        setup: [],
        notes: "",
        provenance: { createdBy: "main", createdAt: now, updatedBy: "main", updatedAt: now },
      },
      result: true,
    }));
    try {
      await executeNodeHostCommand(params({ requestedNode: "frank-pc" }));
      const invoke = mocks.callGatewayTool.mock.calls.at(-1)?.[2] as { nodeId: string; command: string };
      expect(invoke.nodeId).toBe("sidekick-9");
      expect(invoke.command).toBe("shell.run");
    } finally {
      await changeMachine("frank-pc", () => ({ remove: true, result: true }));
    }
  });

  it("refuses as ambiguous through resolveExecNodeSelection when a direct node name collides with a machines record for a different node", async () => {
    mocks.listNodes.mockResolvedValue([
      {
        nodeId: "sidekick-10",
        displayName: "frank-pc",
        platform: "windows",
        connected: true,
        commands: ["shell.run", "shell.close"],
      },
      {
        nodeId: "sidekick-11",
        displayName: "workstation1",
        platform: "windows",
        connected: true,
        commands: ["shell.run", "shell.close"],
      },
    ]);
    const now = Date.now();
    await changeMachine("frank-pc", () => ({
      write: {
        name: "frank-pc",
        kind: "sidekick",
        nodeId: "sidekick-11",
        setup: [],
        notes: "",
        provenance: { createdBy: "main", createdAt: now, updatedBy: "main", updatedAt: now },
      },
      result: true,
    }));
    try {
      await expect(executeNodeHostCommand(params({ requestedNode: "frank-pc" }))).rejects.toThrow(
        /frank-pc \(sidekick-10\).*workstation1 \(sidekick-11\)/,
      );
      expect(mocks.callGatewayTool).not.toHaveBeenCalled();
    } finally {
      await changeMachine("frank-pc", () => ({ remove: true, result: true }));
    }
  });
});

describe("a Vault reference in env, through the exec tool", () => {
  // The guard that owns this message (#422) used to run before the host was
  // known. It now runs after, so that a Sidekick computer -- the one host
  // that substitutes environment values itself -- can take a reference. Every
  // other host, node hosts included, must still get the same refusal, word for
  // word, and must never dispatch.
  const EXPECTED =
    "exec denied: the env parameter does not resolve Vault references, so 'TOKEN' would reach the command as literal text. " +
    "Pass it through the command instead: player-one-vault env TOKEN=vault:{11111111-2222-3333-4444-555555555555} -- <command>.";

  it("refuses verbatim for a headless node host", async () => {
    mocks.listNodes.mockResolvedValue([HEADLESS]);
    // The real caller: the operator's dashboard turn, whose run production holds (`run.ts:505`) and hands the exec
    // tool with its session (`pi-tools.ts:442-448`).
    holdRunTurnOrigin("run-node-env-operator", { origin: "operator", passedOn: false }, "agent:main:main");
    const tool = createExecTool({
      host: "node",
      security: "full",
      ask: "off",
      agentId: "main",
      operatorDeviceTurn: { sessionKey: "agent:main:main", runId: "run-node-env-operator" },
    });

    await expect(
      tool.execute("call-node-env-vault", {
        command: "echo ok",
        env: { TOKEN: "vault:{11111111-2222-3333-4444-555555555555}" },
      }),
    ).rejects.toThrow(EXPECTED);
    expect(mocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("refuses verbatim for the gateway host, unchanged", async () => {
    const tool = createExecTool({ host: "gateway", security: "full", ask: "off" });

    await expect(
      tool.execute("call-gateway-env-vault", {
        command: "echo ok",
        env: { TOKEN: "vault:{11111111-2222-3333-4444-555555555555}" },
      }),
    ).rejects.toThrow(EXPECTED);
  });
});
