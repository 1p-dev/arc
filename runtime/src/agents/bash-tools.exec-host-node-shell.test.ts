// The Easy Rider exec path, end to end from the tool's side: what goes on the
// wire, what comes back to the model, and what the gateway does with a secret
// on the way out and on the way home.
//
// The wire shape is the "Wire contract" section of
// planning/easy-rider/FULL-ACCESS.md, which the companion is built against in a
// separate repository. These assertions are the gateway half of that agreement,
// so a change here that is not agreed there breaks a real integration.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  callGatewayTool: vi.fn(),
}));

vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: mocks.callGatewayTool,
  readGatewayCallOptions: vi.fn(() => ({})),
}));

import { deliverNodeShellExit, deliverNodeShellOutput, resetNodeShellRunsForTests } from "../infra/node-shell-runs.js";
import type { NodeListNode } from "../shared/node-list-types.js";
import {
  registerAgentExecVaultReferenceSecretsHandler,
  registerAgentExecVaultReleaseHandler,
  resetAgentExecVaultUseHandlerForTests,
} from "../vault/agent-exec-use.js";
import { getFinishedSession, getSession, resetProcessRegistryForTests } from "./bash-process-registry.js";
import { executeNodeShellCommand } from "./bash-tools.exec-host-node-shell.js";

const RIDER: NodeListNode = {
  nodeId: "rider-1",
  displayName: "Frank's PC",
  platform: "windows",
  connected: true,
  commands: ["shell.run", "shell.close"],
  caps: ["vault.substitute"],
};

const NO_VAULT_RIDER: NodeListNode = { ...RIDER, caps: [] };

function baseParams(overrides: Record<string, unknown> = {}) {
  return {
    node: RIDER,
    command: "Get-ChildItem",
    vaultWorkspaceRoot: "/workspace/main",
    startRequested: false,
    defaultTimeoutSec: 60,
    sessionKey: "agent:main:aa:chat-1",
    agentId: "main",
    notifyOnExit: false,
    warnings: [] as string[],
    ...overrides,
  } as Parameters<typeof executeNodeShellCommand>[0];
}

function runResult(overrides: Record<string, unknown> = {}) {
  return {
    payload: {
      runId: "ignored",
      ok: true,
      exitCode: 0,
      timedOut: false,
      stdout: "hello\n",
      stderr: "",
      truncated: { stdout: false, stderr: false },
      totalBytes: { stdout: 6, stderr: 0 },
      computer: { name: "Frank's PC", platform: "windows", osVersion: "11" },
      shell: { name: "pwsh", version: "7.4.2" },
      session: { state: "reused", idleTimeoutMs: 1_800_000, cwd: "<home>" },
      substitutedRefs: [],
      ...overrides,
    },
  };
}

function lastInvoke() {
  const call = mocks.callGatewayTool.mock.calls.at(-1);
  return call?.[2] as { nodeId: string; command: string; params: Record<string, unknown> };
}

beforeEach(() => {
  mocks.callGatewayTool.mockReset();
  resetProcessRegistryForTests();
  resetNodeShellRunsForTests();
  resetAgentExecVaultUseHandlerForTests();
});

afterEach(() => {
  resetProcessRegistryForTests();
  resetNodeShellRunsForTests();
  resetAgentExecVaultUseHandlerForTests();
});

describe("shell.run parameters", () => {
  it("sends the command as text with the chat session key and mode run", async () => {
    mocks.callGatewayTool.mockResolvedValue(runResult());
    await executeNodeShellCommand(baseParams({ timeoutSec: 30 }));
    const invoke = lastInvoke();
    expect(invoke.command).toBe("shell.run");
    expect(invoke.nodeId).toBe("rider-1");
    expect(invoke.params).toMatchObject({
      command: "Get-ChildItem",
      shellSessionKey: "agent:main:aa:chat-1",
      mode: "run",
      timeoutMs: 30_000,
      // The whole run, not the shown budget: the gateway retains it and the
      // process tool pages it. Asking the computer for less would destroy the
      // rest at the source (bash-tools.exec-node-output.ts).
      maxOutputBytes: 5_000_000,
      agentId: "main",
      sessionKey: "agent:main:aa:chat-1",
    });
    expect(typeof invoke.params.runId).toBe("string");
    // Never `system.run.prepare`: the shell path has no argv plan.
    expect(mocks.callGatewayTool.mock.calls.every((call) => call[0] === "node.invoke")).toBe(true);
    expect(mocks.callGatewayTool).toHaveBeenCalledTimes(1);
  });

  it("asks the computer for less only when the model asked for less", async () => {
    mocks.callGatewayTool.mockResolvedValue(runResult());
    await executeNodeShellCommand(baseParams({ requestedOutputChars: 2_000 }));
    expect(lastInvoke().params).toMatchObject({ maxOutputBytes: 2_000 });
  });

  it("takes the configured retention and shown budget over the defaults", async () => {
    mocks.callGatewayTool.mockResolvedValue(
      runResult({ stdout: "x".repeat(5_000), totalBytes: { stdout: 5_000, stderr: 0 } }),
    );
    const result = await executeNodeShellCommand(
      baseParams({ nodeOutput: { defaultOutputChars: 1_000, retainOutputMs: 5 * 60_000 } }),
    );
    const text = result.content[0].type === "text" ? result.content[0].text : "";
    expect(text).toContain("showing first 1,000 of 5,000 chars");
    expect(text).toContain("retained for 5 min");
  });

  it("omits cwd unless the model asked for one, so the shell keeps its place", async () => {
    mocks.callGatewayTool.mockResolvedValue(runResult());
    await executeNodeShellCommand(baseParams());
    expect(lastInvoke().params.cwd).toBeUndefined();

    mocks.callGatewayTool.mockClear();
    await executeNodeShellCommand(baseParams({ requestedWorkdir: "C:\\projects" }));
    expect(lastInvoke().params.cwd).toBe("C:\\projects");
  });

  it("passes an accepted shell through and drops one the contract does not name", async () => {
    mocks.callGatewayTool.mockResolvedValue(runResult());
    await executeNodeShellCommand(baseParams({ requestedShell: "PWSH" }));
    expect(lastInvoke().params.shell).toBe("pwsh");

    mocks.callGatewayTool.mockClear();
    await executeNodeShellCommand(baseParams({ requestedShell: "fish" }));
    expect(lastInvoke().params.shell).toBeUndefined();
  });

  it("asks for mode start when the call asked to background", async () => {
    mocks.callGatewayTool.mockResolvedValue({
      payload: { runId: "r", started: true, session: { state: "new", idleTimeoutMs: 1_800_000 } },
    });
    await executeNodeShellCommand(baseParams({ startRequested: true }));
    expect(lastInvoke().params.mode).toBe("start");
  });
});

describe("the result the model reads", () => {
  it("carries both streams, the computer, the shell and the session state", async () => {
    mocks.callGatewayTool.mockResolvedValue(runResult({ stderr: "a warning\n" }));
    const result = await executeNodeShellCommand(baseParams());
    const text = result.content[0].type === "text" ? result.content[0].text : "";
    expect(text).toContain("computer: Frank's PC (windows 11)");
    expect(text).toContain("shell: pwsh 7.4.2");
    expect(text).toContain("shell session: reused");
    expect(text).toContain("stdout:\nhello");
    expect(text).toContain("stderr:\na warning");
    expect(result.details?.status).toBe("completed");
  });

  it("registers the run so process log can page it", async () => {
    mocks.callGatewayTool.mockResolvedValue(runResult());
    const result = await executeNodeShellCommand(baseParams());
    const sessionId = result.details?.status === "completed" ? result.details.sessionId : undefined;
    expect(sessionId).toBeTruthy();
    const finished = getFinishedSession(sessionId as string);
    expect(finished?.aggregated).toContain("hello");
    expect(finished?.exitCode).toBe(0);
  });

  it("retains the whole run even though the result shows a budget's worth", async () => {
    // Ruling 5: complete output, bounded. The model reads the head and the
    // registry holds the rest -- if the registry held only what was shown,
    // the marker's "process log reads the rest" would be a lie.
    const long = `${"a".repeat(1_000)}${"b".repeat(9_000)}`;
    mocks.callGatewayTool.mockResolvedValue(runResult({ stdout: long, totalBytes: { stdout: 10_000, stderr: 0 } }));
    const result = await executeNodeShellCommand(baseParams({ nodeOutput: { defaultOutputChars: 1_000 } }));
    const text = result.content[0].type === "text" ? result.content[0].text : "";
    expect(text).toContain("showing first 1,000 of 10,000 chars");
    expect(text).not.toContain("b".repeat(10));

    const sessionId = result.details?.status === "completed" ? result.details.sessionId : undefined;
    const finished = getFinishedSession(sessionId as string);
    expect(finished?.aggregated).toContain("b".repeat(9_000));
    expect(finished?.aggregated?.startsWith("a".repeat(1_000))).toBe(true);
    // The transcript keeps only what the model saw; the rest is paged, not stored twice.
    const aggregated = result.details?.status === "completed" ? result.details.aggregated : "";
    expect(aggregated.length).toBe(1_000);
  });

  it("returns a mode refusal to the model word for word", async () => {
    mocks.callGatewayTool.mockResolvedValue(
      runResult({
        ok: false,
        error: {
          code: "RIDER_MODE_REFUSED",
          message:
            "Easy Rider on Frank's PC is in Observe only; shell commands need Run commands ticked or Full access",
        },
      }),
    );
    await expect(executeNodeShellCommand(baseParams())).rejects.toThrow(
      "Easy Rider on Frank's PC is in Observe only; shell commands need Run commands ticked or Full access",
    );
  });

  it("fails loudly when the computer returns something that is not a result", async () => {
    mocks.callGatewayTool.mockResolvedValue({ payload: "nope" });
    await expect(executeNodeShellCommand(baseParams())).rejects.toThrow(/invalid shell.run result/);
  });
});

describe("the access mode the computer declares", () => {
  it("refuses in the computer's own words before dispatching or resolving a secret", async () => {
    registerAgentExecVaultReferenceSecretsHandler(async () => {
      throw new Error("the vault must not be reached");
    });
    await expect(
      executeNodeShellCommand(
        baseParams({
          node: { ...RIDER, caps: ["vault.substitute", "rider.mode:observe"] },
          command: "echo vault:{k1}",
        }),
      ),
    ).rejects.toThrow(
      "Easy Rider on Frank's PC is in Observe only; shell commands need Run commands ticked or Full access",
    );
    expect(mocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("refuses Change things with Run commands unticked, and names both remedies", async () => {
    // The mode is high enough and the box is not ticked, so sending the owner
    // to Full access alone would be a switch they do not need to touch.
    await expect(
      executeNodeShellCommand(
        baseParams({ node: { ...RIDER, caps: ["rider.mode:control", "rider.tool:screen", "rider.tool:act"] } }),
      ),
    ).rejects.toThrow(
      "Easy Rider on Frank's PC is in Change things; shell commands need Run commands ticked or Full access",
    );
    expect(mocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("runs in Change things once Run commands is ticked", async () => {
    mocks.callGatewayTool.mockResolvedValue(runResult());
    await executeNodeShellCommand(
      baseParams({ node: { ...RIDER, caps: ["vault.substitute", "rider.mode:control", "rider.tool:shell"] } }),
    );
    expect(mocks.callGatewayTool).toHaveBeenCalledOnce();
  });

  it("runs when the computer says Full access", async () => {
    mocks.callGatewayTool.mockResolvedValue(runResult());
    await executeNodeShellCommand(
      baseParams({ node: { ...RIDER, caps: ["vault.substitute", "rider.mode:full-access"] } }),
    );
    expect(mocks.callGatewayTool).toHaveBeenCalledOnce();
  });

  it("still tries when the computer reports no mode, and relays its refusal verbatim", async () => {
    mocks.callGatewayTool.mockResolvedValue(
      runResult({
        ok: false,
        error: { code: "RIDER_SHELL_MISMATCH", message: "this shell session was started as pwsh" },
      }),
    );
    await expect(executeNodeShellCommand(baseParams({ requestedShell: "bash" }))).rejects.toThrow(
      "this shell session was started as pwsh",
    );
  });

  it("treats a non-zero exit as a result, not a refusal", async () => {
    mocks.callGatewayTool.mockResolvedValue(runResult({ ok: true, exitCode: 1, stderr: "no such file\n" }));
    const result = await executeNodeShellCommand(baseParams());
    expect(result.details?.status).toBe("failed");
    expect(result.content[0].type === "text" && result.content[0].text).toContain("exit code: 1");
  });
});

describe("vault references", () => {
  const SECRET = "sk-live-abcdef";

  function registerVaultBridges() {
    const released: string[][] = [];
    registerAgentExecVaultReferenceSecretsHandler(async (input) => {
      expect(input.workspaceRoot).toBe("/workspace/main");
      expect(input.runtimeIdentity).toBe("rider-node:rider-1");
      return { sessionIds: ["session-1"], values: new Map(input.itemIds.map((id) => [id, SECRET])) };
    });
    registerAgentExecVaultReleaseHandler(async (input) => {
      released.push(input.sessionIds);
    });
    return released;
  }

  it("builds the substitution map from the granted references, then forgets it", async () => {
    registerVaultBridges();
    // Snapshot at dispatch: the map is emptied once it is on the wire, and the
    // invoke arguments hold the same object, so reading it afterwards is how
    // you would wrongly conclude nothing was sent.
    let sentAtDispatch: Record<string, string> | undefined;
    mocks.callGatewayTool.mockImplementation(async (_method: string, _opts: unknown, args: unknown) => {
      const invoke = args as { params: { secrets?: Record<string, string> } };
      sentAtDispatch = { ...invoke.params.secrets };
      return runResult();
    });

    await executeNodeShellCommand(
      baseParams({
        command: "curl -H 'Authorization: Bearer vault:{k1}' https://api.example.com/me",
        env: { TOKEN: "vault:{k1}" },
      }),
    );

    expect(sentAtDispatch).toEqual({ "vault:{k1}": SECRET });
    expect(lastInvoke().params.secrets).toEqual({});
  });

  it("scrubs the value out of stdout and stderr and counts the matches", async () => {
    registerVaultBridges();
    mocks.callGatewayTool.mockResolvedValue(
      runResult({ stdout: `token ${SECRET}\n`, stderr: `failed for ${SECRET}\n` }),
    );
    const result = await executeNodeShellCommand(baseParams({ command: "echo vault:{k1}" }));
    const text = result.content[0].type === "text" ? result.content[0].text : "";
    expect(text).not.toContain(SECRET);
    expect(text).toContain("token [REDACTED]");
    expect(text).toContain("failed for [REDACTED]");
    expect(text).toContain("2 value occurrences scrubbed");
  });

  it("releases the vault sessions once the run has settled", async () => {
    const released = registerVaultBridges();
    mocks.callGatewayTool.mockResolvedValue(runResult());
    await executeNodeShellCommand(baseParams({ command: "echo vault:{k1}" }));
    expect(released).toEqual([["session-1"]]);
  });

  it("refuses before dispatch when the computer does not offer substitution", async () => {
    registerVaultBridges();
    await expect(
      executeNodeShellCommand(baseParams({ node: NO_VAULT_RIDER, command: "echo vault:{k1}" })),
    ).rejects.toThrow(/does not offer Vault substitution/);
    expect(mocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("refuses before dispatch when a reference is not granted", async () => {
    registerAgentExecVaultReferenceSecretsHandler(async () => {
      throw new Error("Vault command use is not granted for k1.");
    });
    await expect(executeNodeShellCommand(baseParams({ command: "echo vault:{k1}" }))).rejects.toThrow(
      /not granted for k1/,
    );
    expect(mocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("keeps the value out of the details the transcript stores", async () => {
    registerVaultBridges();
    mocks.callGatewayTool.mockResolvedValue(runResult({ stdout: `${SECRET}\n` }));
    const result = await executeNodeShellCommand(baseParams({ command: "echo vault:{k1}" }));
    expect(JSON.stringify(result.details)).not.toContain(SECRET);
    const sessionId = result.details?.status === "completed" ? result.details.sessionId : "";
    expect(getFinishedSession(sessionId as string)?.aggregated).not.toContain(SECRET);
  });
});

describe("a backgrounded run", () => {
  const started = {
    payload: { runId: "r", started: true, session: { state: "new", idleTimeoutMs: 1_800_000, cwd: "C:\\" } },
  };

  it("returns at once and pages streamed output through the registry", async () => {
    mocks.callGatewayTool.mockResolvedValue(started);
    const result = await executeNodeShellCommand(baseParams({ startRequested: true }));
    expect(result.details?.status).toBe("running");
    const sessionId = result.details?.status === "running" ? result.details.sessionId : "";
    expect(deliverNodeShellOutput(sessionId, "stdout", "first chunk\n")).toBe(true);
    expect(getSession(sessionId)?.aggregated).toContain("first chunk");

    deliverNodeShellExit(sessionId, {
      runId: sessionId,
      ok: true,
      exitCode: 0,
      timedOut: false,
      stdout: "",
      stderr: "",
      truncated: { stdout: false, stderr: false },
      totalBytes: {},
      computer: {},
      shell: {},
      session: { state: "new" },
      substitutedRefs: [],
    });
    expect(getFinishedSession(sessionId)?.status).toBe("completed");
  });

  // The mai probe: the streaming line named the computer and not the shell,
  // while the foreground header said `shell: pwsh 7.4.2` for the same run.
  it("names the shell the ack reported beside the computer", async () => {
    mocks.callGatewayTool.mockResolvedValue({
      payload: { ...started.payload, shell: { name: "pwsh", version: "7.4" } },
    });
    const result = await executeNodeShellCommand(baseParams({ startRequested: true }));
    const text = result.content[0].type === "text" ? result.content[0].text : "";
    const sessionId = result.details?.status === "running" ? result.details.sessionId : "";
    expect(text.startsWith(`Started on Frank's PC (pwsh 7.4, session ${sessionId}).`)).toBe(true);
  });

  // A companion built to the letter of FULL-ACCESS.md sends no shell at start.
  // The requested shell is a request, not what the computer opened, so it is
  // not borrowed here: pwsh is asked for and the line still says pending.
  it("says the shell is pending when the ack carried none, and never borrows the requested one", async () => {
    mocks.callGatewayTool.mockResolvedValue(started);
    const result = await executeNodeShellCommand(baseParams({ startRequested: true, requestedShell: "pwsh" }));
    const text = result.content[0].type === "text" ? result.content[0].text : "";
    const sessionId = result.details?.status === "running" ? result.details.sessionId : "";
    expect(lastInvoke().params.shell).toBe("pwsh");
    expect(text.startsWith(`Started on Frank's PC (shell pending, session ${sessionId}).`)).toBe(true);
    expect(text).not.toContain("(pwsh");
  });

  it("closes the shell session when the run is killed", async () => {
    mocks.callGatewayTool.mockResolvedValue(started);
    const result = await executeNodeShellCommand(baseParams({ startRequested: true }));
    const sessionId = result.details?.status === "running" ? result.details.sessionId : "";
    mocks.callGatewayTool.mockClear();
    mocks.callGatewayTool.mockResolvedValue({ payload: { ok: true } });
    const outcome = await getSession(sessionId)?.remoteKill?.();
    expect(lastInvoke()).toMatchObject({
      command: "shell.close",
      params: { shellSessionKey: "agent:main:aa:chat-1" },
    });
    expect(outcome?.ok).toBe(true);
    expect(outcome?.message).toContain("ends the whole shell");
  });
});
