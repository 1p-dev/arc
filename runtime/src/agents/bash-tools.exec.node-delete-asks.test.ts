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

// Not about the exec memory guard: commands are admitted as on a host with memory to spare.
vi.mock("../infra/resource-exec-budget.js", async (importOriginal) =>
  (await import("../../test/helpers/exec-admission.js")).admitEveryExec(importOriginal),
);

const { resetProcessRegistryForTests } = await import("./bash-process-registry.js");
const { createExecTool } = await import("./bash-tools.exec.js");
const { resetNodeShellBusyForTests } = await import("./bash-tools.exec-node-shell-busy.js");
const { holdRunTurnOrigin } = await import("./turn-origin.js");

function sidekick(nodeId: string, platform: string) {
  return {
    nodeId,
    displayName: nodeId,
    platform,
    connected: true,
    commands: ["shell.run", "shell.close"],
    caps: [],
  };
}

function shellRunResult(cwd = "/srv") {
  return {
    payload: {
      ok: true,
      exitCode: 0,
      timedOut: false,
      stdout: "done\n",
      stderr: "",
      truncated: { stdout: false, stderr: false },
      totalBytes: { stdout: 5, stderr: 0 },
      computer: { name: "pc", platform: "linux" },
      shell: { name: "bash" },
      session: { state: "new", idleTimeoutMs: 1_800_000, cwd },
      substitutedRefs: [],
    },
  };
}

function shellRuns(): unknown[] {
  return mocks.callGatewayTool.mock.calls.filter(
    (call) => (call[2] as { command?: string } | undefined)?.command === "shell.run",
  );
}

/** The real caller: a turn of the operator's own chat, which may use a paired computer. */
function newTool() {
  holdRunTurnOrigin("run-node-delete", { origin: "operator", passedOn: false }, "agent:main:main");
  const turn = { sessionKey: "agent:main:main", runId: "run-node-delete" };
  return createExecTool({
    host: "node",
    security: "full",
    ask: "off",
    agentId: "main",
    ...turn,
    operatorDeviceTurn: turn,
  });
}

type Held = { status?: string; confirm?: { token: string }; tokenNotAccepted?: string };

async function call(tool: ReturnType<typeof newTool>, args: Record<string, unknown>) {
  const result = await tool.execute(`call-${Math.random()}`, args);
  return { text: JSON.stringify(result.content), details: result.details as Held };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetProcessRegistryForTests();
  resetNodeShellBusyForTests();
  mocks.listNodes.mockResolvedValue([sidekick("pc-1", "linux"), sidekick("pc-2", "linux")]);
  mocks.callGatewayTool.mockResolvedValue(shellRunResult());
});

describe("exec host=node asks before a recursive forced delete", () => {
  it("answers the first call without sending anything, and runs the second that carries the token, once", async () => {
    const tool = newTool();
    const first = await call(tool, { command: "rm -rf build", node: "pc-1" });
    expect(first.details.status).toBe("confirm-required");
    expect(first.text).toContain("not looked at from here");
    expect(shellRuns()).toHaveLength(0);

    await call(tool, {
      command: "rm -rf build",
      node: "pc-1",
      confirm: first.details.confirm?.token,
      reason: "old build output",
    });
    expect(shellRuns()).toHaveLength(1);
    expect((shellRuns()[0] as unknown[])[2]).toMatchObject({ nodeId: "pc-1", params: { command: "rm -rf build" } });
  });

  it("does not open the same delete on a second computer with the first one's token", async () => {
    const tool = newTool();
    const first = await call(tool, { command: "rm -rf build", node: "pc-1" });
    const second = await call(tool, {
      command: "rm -rf build",
      node: "pc-2",
      confirm: first.details.confirm?.token,
      reason: "old build output",
    });
    expect(second.details.status).toBe("confirm-required");
    expect(second.details.tokenNotAccepted).toContain("different computer");
    expect(shellRuns()).toHaveLength(0);
  });

  it("asks again for a changed command", async () => {
    const tool = newTool();
    const first = await call(tool, { command: "rm -rf build", node: "pc-1" });
    const changed = await call(tool, {
      command: "rm -rf build other",
      node: "pc-1",
      confirm: first.details.confirm?.token,
      reason: "old build output",
    });
    expect(changed.details.status).toBe("confirm-required");
    expect(shellRuns()).toHaveLength(0);
  });

  it("asks again when the chat's shell moved to another folder between the two calls", async () => {
    const tool = newTool();
    mocks.callGatewayTool.mockResolvedValueOnce(shellRunResult("/srv"));
    await call(tool, { command: "ls", node: "pc-1" });
    const first = await call(tool, { command: "rm -rf build", node: "pc-1" });
    mocks.callGatewayTool.mockResolvedValueOnce(shellRunResult("/important"));
    await call(tool, { command: "cd /important", node: "pc-1" });
    const second = await call(tool, {
      command: "rm -rf build",
      node: "pc-1",
      confirm: first.details.confirm?.token,
      reason: "old build output",
    });
    expect(second.details.status).toBe("confirm-required");
    expect(second.details.tokenNotAccepted).toContain("different working directory");
    expect(shellRuns()).toHaveLength(2);
  });

  it("asks for a background run and for one in a shell asked for by name, before anything is sent", async () => {
    mocks.listNodes.mockResolvedValue([sidekick("pc-1", "windows")]);
    const tool = newTool();
    const background = await call(tool, { command: "Remove-Item -Recurse -Force build", background: true });
    const named = await call(tool, { command: "rm -rf build", shell: "bash", yieldMs: 500 });
    const powershell = await call(tool, { command: "cd C:\\a\nRemove-Item -Recurse -Force build", shell: "pwsh" });
    expect([background, named, powershell].map((held) => held.details.status)).toEqual([
      "confirm-required",
      "confirm-required",
      "confirm-required",
    ]);
    expect(shellRuns()).toHaveLength(0);
  });

  it("runs at once what is not both recursive and forced, and rm -rf typed for PowerShell", async () => {
    mocks.listNodes.mockResolvedValue([sidekick("pc-1", "windows")]);
    const tool = newTool();
    await call(tool, { command: "rm file.txt" });
    await call(tool, { command: "rm -r dir" });
    await call(tool, { command: "rm -rf build", shell: "pwsh" });
    expect(shellRuns()).toHaveLength(3);
  });

  it("refuses the root by name, and answers a computer that is not attached as before", async () => {
    const tool = newTool();
    await expect(call(tool, { command: "rm -rf /", node: "pc-1" })).rejects.toThrow(/no confirmation unlocks/);
    mocks.listNodes.mockResolvedValue([]);
    await expect(call(tool, { command: "rm -rf build" })).rejects.toThrow(/did NOT run on the gateway host/);
    expect(shellRuns()).toHaveLength(0);
  });
});
