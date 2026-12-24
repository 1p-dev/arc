// The Sidekick exec path, end to end from the tool's side: what goes on the
// wire, what comes back to the model, and what the gateway does with a secret
// on the way out and on the way home.
//
// The wire shape is the "Wire contract" section of
// private-repo/1p/plans/sidekick/sections/05-full-access.md, which the companion is built against in a
// separate repository. These assertions are the gateway half of that agreement,
// so a change here that is not agreed there breaks a real integration.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  callGatewayTool: vi.fn(),
}));

vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: mocks.callGatewayTool,
  readGatewayCallOptions: vi.fn(() => ({})),
}));

import { deliverNodeShellExit, deliverNodeShellOutput, resetNodeShellRunsForTests } from "../infra/node-shell-runs.js";
import { withSidekickAccessCaps } from "../infra/sidekick-mode.js";
import type { NodeListNode } from "../shared/node-list-types.js";
import {
  registerAgentExecVaultReferenceSecretsHandler,
  registerAgentExecVaultReleaseHandler,
  resetAgentExecVaultUseHandlerForTests,
} from "../vault/agent-exec-use.js";
import { getFinishedSession, getSession, resetProcessRegistryForTests } from "./bash-process-registry.js";
import { executeNodeShellCommand } from "./bash-tools.exec-host-node-shell.js";
import { resetNodeShellBusyForTests } from "./bash-tools.exec-node-shell-busy.js";
import { createProcessTool } from "./bash-tools.process.js";
import {
  listDurableWakes,
  resetDurableWakeLedgerForTests,
  setDurableWakeLedgerPathForTests,
} from "./durable-wake-ledger.js";

const SIDEKICK: NodeListNode = {
  nodeId: "sidekick-1",
  displayName: "Frank's PC",
  platform: "windows",
  connected: true,
  commands: ["shell.run", "shell.close"],
  caps: ["vault.substitute"],
};

const POSIX_SIDEKICK: NodeListNode = {
  ...SIDEKICK,
  displayName: "Studio",
  platform: "darwin",
};

const NO_VAULT_SIDEKICK: NodeListNode = { ...POSIX_SIDEKICK, caps: [] };

function baseParams(overrides: Record<string, unknown> = {}) {
  return {
    node: SIDEKICK,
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
      session: { state: "reused", idleTimeoutMs: 1_800_000, cwd: "C:\\Users\\operator" },
      substitutedRefs: [],
      ...overrides,
    },
  };
}

/** The run id both a running and a finished result carry. */
function sessionIdOf(result: Awaited<ReturnType<typeof executeNodeShellCommand>>): string {
  const details = result.details;
  if (details?.status === "running" || details?.status === "completed" || details?.status === "failed") {
    return details.sessionId ?? "";
  }
  return "";
}

function lastInvoke() {
  const call = mocks.callGatewayTool.mock.calls.at(-1);
  return call?.[2] as { nodeId: string; command: string; params: Record<string, unknown> };
}

// A yielding run that overruns its window arms a real completion callback, and
// that registration is durable: it gets its own directory rather than the
// machine's state dir.
let ledgerDir: string;

beforeEach(() => {
  mocks.callGatewayTool.mockReset();
  resetProcessRegistryForTests();
  resetNodeShellRunsForTests();
  resetNodeShellBusyForTests();
  resetAgentExecVaultUseHandlerForTests();
  ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), "node-shell-wake-"));
  resetDurableWakeLedgerForTests();
  setDurableWakeLedgerPathForTests(path.join(ledgerDir, "wake-ledger.json"));
});

afterEach(() => {
  resetProcessRegistryForTests();
  resetNodeShellRunsForTests();
  resetNodeShellBusyForTests();
  resetAgentExecVaultUseHandlerForTests();
  resetDurableWakeLedgerForTests();
  fs.rmSync(ledgerDir, { recursive: true, force: true });
});

describe("shell.run parameters", () => {
  it("sends the command as text with the chat session key and mode run", async () => {
    mocks.callGatewayTool.mockResolvedValue(runResult());
    await executeNodeShellCommand(baseParams({ timeoutSec: 30 }));
    const invoke = lastInvoke();
    expect(invoke.command).toBe("shell.run");
    expect(invoke.nodeId).toBe("sidekick-1");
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
          code: "SIDEKICK_MODE_REFUSED",
          message: "Sidekick on Frank's PC is in Observe only; shell commands need Run commands ticked or Full access",
        },
      }),
    );
    await expect(executeNodeShellCommand(baseParams())).rejects.toThrow(
      "Sidekick on Frank's PC is in Observe only; shell commands need Run commands ticked or Full access",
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
          node: { ...SIDEKICK, caps: ["vault.substitute", "sidekick.mode:observe"] },
          command: "echo vault:{k1}",
        }),
      ),
    ).rejects.toThrow(
      "Sidekick on Frank's PC is in Observe only; shell commands need Run commands ticked or Full access",
    );
    expect(mocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("refuses Change things with Run commands unticked, and names both remedies", async () => {
    // The mode is high enough and the box is not ticked, so sending the owner
    // to Full access alone would be a switch they do not need to touch.
    await expect(
      executeNodeShellCommand(
        baseParams({
          node: { ...SIDEKICK, caps: ["sidekick.mode:control", "sidekick.tool:screen", "sidekick.tool:act"] },
        }),
      ),
    ).rejects.toThrow(
      "Sidekick on Frank's PC is in Change things; shell commands need Run commands ticked or Full access",
    );
    expect(mocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("refuses a Linux node in Linux words: the sudo command, no ticks and no page", async () => {
    // A Linux node has no ticks and no connection page. The code and the
    // declared mode are the same; only the sentence changes.
    await expect(
      executeNodeShellCommand(
        baseParams({ node: { ...SIDEKICK, displayName: "web-1", platform: "linux", caps: ["sidekick.mode:observe"] } }),
      ),
    ).rejects.toThrow(
      'Sidekick on web-1 is in Observe only; shell commands need Change things or Full access. Ask whoever administers this computer to run "sudo sidekick access change"; "sidekick status" shows where access stands',
    );
    expect(mocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("keeps the desktop words on macOS", async () => {
    await expect(
      executeNodeShellCommand(baseParams({ node: { ...SIDEKICK, platform: "macos", caps: ["sidekick.mode:off"] } })),
    ).rejects.toThrow("Sidekick on Frank's PC is in Off; shell commands need Run commands ticked or Full access");
  });

  it("runs in Change things once Run commands is ticked", async () => {
    mocks.callGatewayTool.mockResolvedValue(runResult());
    await executeNodeShellCommand(
      baseParams({ node: { ...SIDEKICK, caps: ["vault.substitute", "sidekick.mode:control", "sidekick.tool:shell"] } }),
    );
    expect(mocks.callGatewayTool).toHaveBeenCalledOnce();
  });

  it("follows a tick change the gateway recorded while the computer stayed connected", async () => {
    // #740: the caps `sidekick.mode.changed` writes back are exactly what this
    // pre-check reads, so the two halves are pinned together here. Neither the
    // mode word nor the connection changes across these two calls.
    const connected = ["vault.substitute", "sidekick.mode:control", "sidekick.tool:screen", "sidekick.tool:shell"];
    const unticked = withSidekickAccessCaps(connected, "control", ["screen"]);
    await expect(executeNodeShellCommand(baseParams({ node: { ...SIDEKICK, caps: unticked } }))).rejects.toThrow(
      "Sidekick on Frank's PC is in Change things; shell commands need Run commands ticked or Full access",
    );
    expect(mocks.callGatewayTool).not.toHaveBeenCalled();

    mocks.callGatewayTool.mockResolvedValue(runResult());
    await executeNodeShellCommand(
      baseParams({ node: { ...SIDEKICK, caps: withSidekickAccessCaps(unticked, "control", ["screen", "shell"]) } }),
    );
    expect(mocks.callGatewayTool).toHaveBeenCalledOnce();
  });

  it("runs when the computer says Full access", async () => {
    mocks.callGatewayTool.mockResolvedValue(runResult());
    await executeNodeShellCommand(
      baseParams({ node: { ...SIDEKICK, caps: ["vault.substitute", "sidekick.mode:full-access"] } }),
    );
    expect(mocks.callGatewayTool).toHaveBeenCalledOnce();
  });

  it("still tries when the computer reports no mode, and relays its refusal verbatim", async () => {
    mocks.callGatewayTool.mockResolvedValue(
      runResult({
        ok: false,
        error: { code: "SIDEKICK_SHELL_MISMATCH", message: "this shell session was started as pwsh" },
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
      expect(input.runtimeIdentity).toBe("sidekick-node:sidekick-1");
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
        node: POSIX_SIDEKICK,
        command: "curl -H 'Authorization: Bearer vault:{k1}' https://api.example.com/me",
        env: { TOKEN: "vault:{k1}" },
      }),
    );

    expect(sentAtDispatch).toEqual({ "vault:{k1}": SECRET });
    expect(lastInvoke().params.secrets).toEqual({});
  });

  it("allows vault references on a Linux node", async () => {
    registerVaultBridges();
    let sentAtDispatch: Record<string, string> | undefined;
    mocks.callGatewayTool.mockImplementation(async (_method: string, _opts: unknown, args: unknown) => {
      const invoke = args as { params: { secrets?: Record<string, string> } };
      sentAtDispatch = { ...invoke.params.secrets };
      return runResult({
        computer: { name: "devbox", platform: "linux", osVersion: "6.8" },
        shell: { name: "bash", version: "5.2" },
      });
    });

    await executeNodeShellCommand(
      baseParams({
        node: { ...POSIX_SIDEKICK, displayName: "devbox", platform: "linux" },
        command: "echo vault:{k1}",
        env: { TOKEN: "vault:{k1}" },
      }),
    );

    expect(sentAtDispatch).toEqual({ "vault:{k1}": SECRET });
  });

  it("scrubs the value out of stdout and stderr and counts the matches", async () => {
    registerVaultBridges();
    mocks.callGatewayTool.mockResolvedValue(
      runResult({ stdout: `token ${SECRET}\n`, stderr: `failed for ${SECRET}\n` }),
    );
    const result = await executeNodeShellCommand(baseParams({ node: POSIX_SIDEKICK, command: "echo vault:{k1}" }));
    const text = result.content[0].type === "text" ? result.content[0].text : "";
    expect(text).not.toContain(SECRET);
    expect(text).toContain("token [REDACTED]");
    expect(text).toContain("failed for [REDACTED]");
    expect(text).toContain("2 value occurrences scrubbed");
  });

  it("releases the vault sessions once the run has settled", async () => {
    const released = registerVaultBridges();
    mocks.callGatewayTool.mockResolvedValue(runResult());
    await executeNodeShellCommand(baseParams({ node: POSIX_SIDEKICK, command: "echo vault:{k1}" }));
    expect(released).toEqual([["session-1"]]);
  });

  it("refuses before dispatch when the computer does not offer substitution", async () => {
    registerVaultBridges();
    await expect(
      executeNodeShellCommand(baseParams({ node: NO_VAULT_SIDEKICK, command: "echo vault:{k1}" })),
    ).rejects.toThrow(/does not offer Vault substitution/);
    expect(mocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("refuses before dispatch and Vault resolution for a Windows node command or env reference", async () => {
    registerAgentExecVaultReferenceSecretsHandler(async () => {
      throw new Error("the vault must not be reached");
    });

    for (const node of [
      { ...SIDEKICK, platform: "win32" },
      { ...SIDEKICK, platform: "windows" },
      { ...SIDEKICK, platform: undefined, caps: ["vault.substitute", "sidekick.shell:Windows PowerShell"] },
      { ...SIDEKICK, platform: undefined, caps: ["vault.substitute", "sidekick.shell:PowerShell 7"] },
      { ...SIDEKICK, platform: undefined, caps: ["vault.substitute", "sidekick.shell:pwsh"] },
      { ...SIDEKICK, platform: "linux", caps: ["vault.substitute", "sidekick.shell:PowerShell 7"] },
    ]) {
      await expect(executeNodeShellCommand(baseParams({ node, command: "echo vault:{k1}" }))).rejects.toThrow(
        /exec denied: Vault references are not supported on Frank's PC \(Windows\).*player-one-vault.*macOS or Linux/,
      );
      await expect(
        executeNodeShellCommand(baseParams({ node, command: "Get-ChildItem", env: { TOKEN: "vault:{k1}" } })),
      ).rejects.toThrow(
        /exec denied: Vault references are not supported on Frank's PC \(Windows\).*player-one-vault.*macOS or Linux/,
      );
    }
    await expect(
      executeNodeShellCommand(
        baseParams({
          node: { ...SIDEKICK, platform: undefined, caps: ["vault.substitute"] },
          command: "echo vault:{k1}",
        }),
      ),
    ).rejects.toThrow(/only supported on macOS and Linux paired computers.*player-one-vault/);
    await expect(
      executeNodeShellCommand(
        baseParams({
          node: { ...POSIX_SIDEKICK, platform: "linux" },
          requestedShell: "pwsh",
          command: "echo vault:{k1}",
        }),
      ),
    ).rejects.toThrow(/not supported with shell "pwsh".*player-one-vault/);
    expect(mocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("runs a plain command without Vault references on a Windows node", async () => {
    mocks.callGatewayTool.mockResolvedValue(runResult());
    const result = await executeNodeShellCommand(
      baseParams({ node: { ...SIDEKICK, platform: "win32" }, command: "Get-ChildItem" }),
    );
    expect(result.details?.status).toBe("completed");
    expect(mocks.callGatewayTool).toHaveBeenCalledOnce();
  });

  it("refuses before dispatch when a reference is not granted", async () => {
    registerAgentExecVaultReferenceSecretsHandler(async () => {
      throw new Error("Vault command use is not granted for k1.");
    });
    await expect(
      executeNodeShellCommand(baseParams({ node: POSIX_SIDEKICK, command: "echo vault:{k1}" })),
    ).rejects.toThrow(/not granted for k1/);
    expect(mocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("keeps the value out of the details the transcript stores", async () => {
    registerVaultBridges();
    mocks.callGatewayTool.mockResolvedValue(runResult({ stdout: `${SECRET}\n` }));
    const result = await executeNodeShellCommand(baseParams({ node: POSIX_SIDEKICK, command: "echo vault:{k1}" }));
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

// A command that finishes reads as finished, whoever it ran for. Two things
// used to stop that on a paired computer: the exit could arrive before anything
// was holding the run, and a `yieldMs` call backgrounded the moment the computer
// said "started" instead of waiting its window out. A beta tester saw both as
// one symptom -- "completed successfully, but the UI continued showing it as
// active until manually checked with process poll".
describe("a run that ends before the chat is told", () => {
  const started = {
    payload: { runId: "r", started: true, session: { state: "new", idleTimeoutMs: 1_800_000, cwd: "C:\\" } },
  };

  function exitPayload(runId: string, overrides: Record<string, unknown> = {}) {
    return {
      runId,
      ok: true,
      exitCode: 0,
      timedOut: false,
      stdout: "hello\n",
      stderr: "",
      truncated: { stdout: false, stderr: false },
      totalBytes: { stdout: 6, stderr: 0 },
      computer: { name: "Frank's PC", platform: "windows", osVersion: "11" },
      shell: { name: "pwsh", version: "7.4.2" },
      session: { state: "new", idleTimeoutMs: 1_800_000, cwd: "C:\\Users\\operator" },
      substitutedRefs: [],
      ...overrides,
    };
  }

  /** The exit lands while the start acknowledgement is still on its way back. */
  function answerAfterExit(overrides: Record<string, unknown> = {}) {
    const delivered: boolean[] = [];
    mocks.callGatewayTool.mockImplementation(async (_method: string, _opts: unknown, args: unknown) => {
      const runId = (args as { params: { runId: string } }).params.runId;
      delivered.push(deliverNodeShellExit(runId, exitPayload(runId, overrides)));
      return started;
    });
    return delivered;
  }

  /** The ordinary order: the run answers, then ends a moment later. */
  function answerThenExit(afterMs: number, overrides: Record<string, unknown> = {}) {
    mocks.callGatewayTool.mockImplementation(async (_method: string, _opts: unknown, args: unknown) => {
      const runId = (args as { params: { runId: string } }).params.runId;
      setTimeout(() => deliverNodeShellExit(runId, exitPayload(runId, overrides)), afterMs);
      return started;
    });
  }

  // The gateway drops a `shell.exit` for a run nobody holds, by design, and the
  // computer emits it from the task it spawned rather than from the call that
  // answers -- so nothing orders it after the acknowledgement.
  it("records an exit that arrives before the acknowledgement resolves", async () => {
    const delivered = answerAfterExit();
    const result = await executeNodeShellCommand(baseParams({ startRequested: true }));
    const sessionId = sessionIdOf(result);
    expect(delivered).toEqual([true]);
    const finished = getFinishedSession(sessionId);
    expect(finished?.status).toBe("completed");
    expect(finished?.exitCode).toBe(0);
    expect(finished?.aggregated).toContain("hello");
  });

  it("returns the finished run when it ends inside the yield window, and arms nothing", async () => {
    answerThenExit(5);
    const result = await executeNodeShellCommand(
      baseParams({ startRequested: true, yieldWindowMs: 10_000, notifyOnExit: true }),
    );
    expect(result.details?.status).toBe("completed");
    expect(result.details?.status === "completed" && result.details.exitCode).toBe(0);
    const text = result.content[0].type === "text" ? result.content[0].text : "";
    expect(text).toContain("computer: Frank's PC (windows 11)");
    expect(text).toContain("stdout:\nhello");
    expect(text).toContain("exit code: 0");
    expect(text).not.toContain("Started on");
    expect(getFinishedSession(sessionIdOf(result))?.aggregated).toContain("hello");
    // Nothing is owed: the result the model just read is the whole answer, so a
    // completion callback would say it a second time in its own turn, and the
    // ledger would hold an exit to replay after a restart.
    expect(listDurableWakes()).toEqual([]);
  });

  it("carries a non-zero exit back as a result rather than a refusal", async () => {
    answerThenExit(5, { exitCode: 1, stdout: "", stderr: "no such file\n" });
    const result = await executeNodeShellCommand(baseParams({ startRequested: true, yieldWindowMs: 10_000 }));
    expect(result.details?.status).toBe("failed");
    expect(result.content[0].type === "text" && result.content[0].text).toContain("exit code: 1");
  });

  it("backgrounds a run that outlasts the window, with the callback armed", async () => {
    mocks.callGatewayTool.mockResolvedValue(started);
    const result = await executeNodeShellCommand(
      baseParams({ startRequested: true, yieldWindowMs: 20, notifyOnExit: true }),
    );
    expect(result.details?.status).toBe("running");
    const text = result.content[0].type === "text" ? result.content[0].text : "";
    expect(text.startsWith("Started on Frank's PC")).toBe(true);
    expect(getSession(sessionIdOf(result))?.completionCallbackRegistered).toBe(true);
    expect(listDurableWakes().map((wake) => wake.payload.processId)).toEqual([sessionIdOf(result)]);
  });

  // `background: true` is a promise to hand the run over, not to wait for it.
  it("hands a background run over at once even when it has already finished", async () => {
    const delivered = answerAfterExit();
    const result = await executeNodeShellCommand(
      baseParams({ startRequested: true, yieldWindowMs: 0, notifyOnExit: true }),
    );
    expect(result.details?.status).toBe("running");
    expect(delivered).toEqual([true]);
    expect(getFinishedSession(sessionIdOf(result))?.status).toBe("completed");
  });
});

// The seam lane 4 fell through on 2026-09-10: an over-budget run whose result
// carried the marker, then `process log` with the number the marker named,
// answering `(no output recorded)`. The retention was never the problem -- the
// registry held the whole run -- but the marker quoted CHARACTERS and
// `process log`'s offset counts LINES, so the agent paged from a line index far
// past the end of a 20,000-line log and read the empty slice as lost output.
// These tests hold the two units together end to end.
describe("paging an over-budget run through the process tool", () => {
  const LINE_COUNT = 20_000;
  const commas = (value: number) => value.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");

  /** `probe-line-1\n ... probe-line-20000\n`, the shape lane 4 ran. */
  const probeLines = () => `${Array.from({ length: LINE_COUNT }, (_, i) => `probe-line-${i + 1}`).join("\n")}\n`;

  /** The offset the marker tells the model to pass, read back out of the marker. */
  function pagingOffsetFrom(text: string): number {
    const match = text.match(/process log sessionId=\S+ offset=(\d+)/);
    expect(match, `no paging offset in the marker:\n${text}`).toBeTruthy();
    return Number(match?.[1]);
  }

  async function logAt(sessionId: string, offset?: number, limit?: number) {
    const page = await createProcessTool().execute("toolcall", { action: "log", sessionId, offset, limit });
    return page.content[0].type === "text" ? page.content[0].text : "";
  }

  async function runOverBudget(overrides: Record<string, unknown> = {}) {
    const stdout = probeLines();
    mocks.callGatewayTool.mockResolvedValue(
      runResult({ stdout, totalBytes: { stdout: stdout.length, stderr: 0 }, ...overrides }),
    );
    const result = await executeNodeShellCommand(baseParams());
    const text = result.content[0].type === "text" ? result.content[0].text : "";
    const sessionId = result.details?.status === "completed" ? (result.details.sessionId as string) : "";
    expect(sessionId).toBeTruthy();
    return { stdout, text, sessionId };
  }

  it("over the shown budget but under the wire clamp: the marker names the offset that resumes the log", async () => {
    const { stdout, text, sessionId } = await runOverBudget();
    // Under the clamp, so nothing was lost at the source and every clause about
    // the computer's own cap must be absent.
    expect(text).toContain(`showing first ${commas(20_000)} of ${commas(stdout.length)} chars`);
    expect(text).not.toContain("the computer capped the output");

    const offset = pagingOffsetFrom(text);
    const lines = stdout.split("\n");
    // Exactly where the result stopped: the last line it showed whole is the
    // one before the offset, and the offset is the next one.
    expect(text).toContain(lines[offset - 1]);
    expect(await logAt(sessionId, offset, 1)).toBe(lines[offset]);
  });

  it("keeps every line of the run pageable, so the last line is still readable", async () => {
    const { sessionId } = await runOverBudget();
    expect((await logAt(sessionId, LINE_COUNT - 1)).trim()).toBe(`probe-line-${LINE_COUNT}`);
  });

  it("says an offset is past the end rather than answering as if nothing was retained", async () => {
    const { stdout, sessionId } = await runOverBudget();
    // What lane 4's agent actually did: pass the marker's CHARACTER count as
    // the offset. It must not read as "the output is gone".
    const paged = await logAt(sessionId, stdout.length);
    expect(paged).not.toBe("(no output recorded)");
    expect(paged).toContain(`nothing at offset ${stdout.length}`);
    expect(paged).toContain(`${LINE_COUNT} lines`);
  });

  it("over both limits: the marker names the paging offset and the computer's own cap", async () => {
    const { text } = await runOverBudget({
      truncated: { stdout: true, stderr: false },
      totalBytes: { stdout: 9_000_000, stderr: 0 },
    });
    expect(text).toMatch(/process log sessionId=\S+ offset=\d+ reads the rest/);
    expect(text).toContain("offset and limit count lines, not chars");
    expect(text).toContain("the computer capped the output at 5 MB, so the rest was never sent");
  });

  it("pages stderr from past the whole of stdout, since the log holds both streams", async () => {
    const stdout = "out-1\nout-2\nout-3\n";
    // Fixed-width names, so "was this line shown?" has one answer: a cut line
    // cannot read as a shorter whole one.
    const errLines = Array.from({ length: 400 }, (_, i) => `err-${String(i + 1).padStart(4, "0")}`);
    const stderr = `${errLines.join("\n")}\n`;
    mocks.callGatewayTool.mockResolvedValue(
      runResult({ stdout, stderr, totalBytes: { stdout: stdout.length, stderr: stderr.length } }),
    );
    const result = await executeNodeShellCommand(baseParams({ nodeOutput: { defaultOutputChars: 500 } }));
    const text = result.content[0].type === "text" ? result.content[0].text : "";
    const sessionId = result.details?.status === "completed" ? (result.details.sessionId as string) : "";

    // stderr's own marker: its offset has to count the whole of stdout first,
    // or it pages a line the result already showed.
    const offset = pagingOffsetFrom(text.split("stderr:")[1]);
    const next = await logAt(sessionId, offset, 1);
    expect(errLines).toContain(next);
    expect(text).not.toContain(next);
    expect(text).toContain(errLines[errLines.indexOf(next) - 1]);
  });
});

describe("shown computer name on labeled nodes", () => {
  it("uses the node's label in mode refusals, vault refusals, and backgrounded start text", async () => {
    const labeled: NodeListNode = {
      ...POSIX_SIDEKICK,
      platform: "linux",
      displayName: "devbox",
      label: "devbox (2)",
    };

    await expect(
      executeNodeShellCommand(
        baseParams({
          node: { ...labeled, caps: withSidekickAccessCaps(labeled.caps, "observe", []) },
        }),
      ),
    ).rejects.toThrow(/devbox \(2\)/);

    await expect(
      executeNodeShellCommand(
        baseParams({
          node: { ...labeled, caps: [] },
          command: "echo vault:{11111111-2222-3333-4444-555555555555}",
        }),
      ),
    ).rejects.toThrow(/exec denied: devbox \(2\) does not offer Vault substitution/);

    await expect(
      executeNodeShellCommand(
        baseParams({
          node: { ...labeled, platform: "win32" },
          command: "echo vault:{11111111-2222-3333-4444-555555555555}",
        }),
      ),
    ).rejects.toThrow(/exec denied: Vault references are not supported on devbox \(2\) \(Windows\)/);

    mocks.callGatewayTool.mockResolvedValue({
      payload: {
        started: true,
        runId: "ignored",
        shell: { name: "bash" },
        session: { state: "new", idleTimeoutMs: 1_800_000 },
      },
    });
    const started = await executeNodeShellCommand(
      baseParams({
        node: labeled,
        startRequested: true,
      }),
    );
    const startedText = started.content[0].type === "text" ? started.content[0].text : "";
    expect(startedText).toContain("Started on devbox (2)");
  });
});
