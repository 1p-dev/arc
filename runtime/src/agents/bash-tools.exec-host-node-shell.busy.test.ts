// 1p-dev/sidekick#1: a command for a paired computer while another command from
// the same chat is still running in that chat's shell there.
//
// Every Sidekick holds the chat's shell for one command at a time. One released
// before the busy refusal holds a second command until the first ends, so a
// `yieldMs` call died at the runtime's ten second wait for the start as a
// retriable `gateway timeout after 10000ms`, and the held command ran later with
// nobody listening. These cover the three pairings the fix has to keep working:
// a current runtime with an old Sidekick (no busy code at all), with a current
// one (which answers `SIDEKICK_SHELL_BUSY` at once), and the shape an older
// runtime reads that answer through.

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

import { deliverNodeShellExit, resetNodeShellRunsForTests } from "../infra/node-shell-runs.js";
import type { NodeListNode } from "../shared/node-list-types.js";
import { getSession, resetProcessRegistryForTests } from "./bash-process-registry.js";
import { executeNodeShellCommand } from "./bash-tools.exec-host-node-shell.js";
import { resetNodeShellBusyForTests } from "./bash-tools.exec-node-shell-busy.js";
import {
  nodeShellRefusal,
  parseNodeShellRunResult,
  parseNodeShellStartAck,
} from "./bash-tools.exec-node-shell-contract.js";
import { resetDurableWakeLedgerForTests, setDurableWakeLedgerPathForTests } from "./durable-wake-ledger.js";
import { classifyToolError } from "./tools/tool-error-context.js";

const SIDEKICK: NodeListNode = {
  nodeId: "sidekick-1",
  displayName: "Frank's PC",
  platform: "windows",
  connected: true,
  commands: ["shell.run", "shell.close"],
  caps: [],
};

const CHAT_KEY = "agent:main:aa:chat-1";

function params(overrides: Record<string, unknown> = {}) {
  return {
    node: SIDEKICK,
    command: "Get-Date",
    vaultWorkspaceRoot: "/workspace/main",
    startRequested: false,
    defaultTimeoutSec: 60,
    sessionKey: CHAT_KEY,
    agentId: "main",
    notifyOnExit: false,
    warnings: [] as string[],
    ...overrides,
  } as Parameters<typeof executeNodeShellCommand>[0];
}

/** What a computer answers a waiting run with. */
function finished(runId: string, overrides: Record<string, unknown> = {}) {
  return {
    runId,
    ok: true,
    exitCode: 0,
    timedOut: false,
    stdout: "Thursday 12 November 2026\n",
    stderr: "",
    truncated: { stdout: false, stderr: false },
    totalBytes: { stdout: 26, stderr: 0 },
    computer: { name: "Frank's PC", platform: "windows", osVersion: "10.0.22621" },
    shell: { name: "pwsh", version: "7.6.9" },
    session: { state: "new", idleTimeoutMs: 1_800_000, cwd: "C:\\work" },
    substitutedRefs: [],
    ...overrides,
  };
}

/** The busy refusal, exactly as the core writes it (`crates/shell/src/manager.rs`). */
function busyError(holder: string) {
  return {
    code: "SIDEKICK_SHELL_BUSY",
    message:
      `the shell for this conversation on Frank's PC is busy: run ${holder} has been running in the background for ` +
      `12 minutes, and a shell runs one command at a time, so this command was not run. Wait for run ${holder} to ` +
      `finish, poll it with the process tool, or kill it there (sessionId ${holder}) to close that shell, then send ` +
      "this command again.",
    details: { runId: holder, runningMs: 720_000, mode: "start" },
  };
}

type Call = { method: string; command: string; params: Record<string, unknown> };

/**
 * A computer that answers `shell.run` through `answer` and `shell.close` with
 * `{closed}`, recording every call.
 */
function computer(answer: (call: Call) => unknown) {
  const calls: Call[] = [];
  mocks.callGatewayTool.mockImplementation(async (method: string, _opts: unknown, args: unknown) => {
    const { command, params: callParams } = args as { command: string; params: Record<string, unknown> };
    const call = { method, command, params: callParams };
    calls.push(call);
    if (command === "shell.close") {
      return { payload: { shellSessionKey: callParams.shellSessionKey, closed: true } };
    }
    return answer(call);
  });
  return {
    calls,
    runs: () => calls.filter((call) => call.command === "shell.run"),
    closes: () => calls.filter((call) => call.command === "shell.close").map((call) => call.params.shellSessionKey),
  };
}

/** The ack of a streaming run that started in the chat's shell at `cwd`. */
function startedAck(call: Call, cwd = "C:\\work") {
  return {
    payload: {
      runId: call.params.runId,
      started: true,
      shell: { name: "pwsh", version: "7.6.9" },
      session: { state: "reused", idleTimeoutMs: 1_800_000, cwd, shellSessionKey: call.params.shellSessionKey },
    },
  };
}

function textOf(result: Awaited<ReturnType<typeof executeNodeShellCommand>>): string {
  return result.content[0]?.type === "text" ? result.content[0].text : "";
}

function idOf(result: Awaited<ReturnType<typeof executeNodeShellCommand>>): string {
  const details = result.details;
  return details && "sessionId" in details ? String(details.sessionId ?? "") : "";
}

/** The close of a one-off shell is not awaited by the call; give it its turn. */
async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

let ledgerDir: string;

beforeEach(() => {
  mocks.callGatewayTool.mockReset();
  resetProcessRegistryForTests();
  resetNodeShellRunsForTests();
  resetNodeShellBusyForTests();
  ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), "node-shell-busy-"));
  resetDurableWakeLedgerForTests();
  setDurableWakeLedgerPathForTests(path.join(ledgerDir, "wake-ledger.json"));
});

afterEach(() => {
  resetProcessRegistryForTests();
  resetNodeShellRunsForTests();
  resetNodeShellBusyForTests();
  resetDurableWakeLedgerForTests();
  fs.rmSync(ledgerDir, { recursive: true, force: true });
});

describe("a command while this chat's background command holds its shell", () => {
  // The issue's own reproduction: Start-Sleep in the background, then Get-Date.
  // Nothing here answers busy, which is every Sidekick installed today.
  it("runs in a one-off shell where the chat's shell is, and closes that shell after", async () => {
    const node = computer((call) =>
      call.params.mode === "start" ? startedAck(call) : { payload: finished(String(call.params.runId)) },
    );
    const background = await executeNodeShellCommand(
      params({ command: "Start-Sleep 600", startRequested: true, yieldWindowMs: 0, notifyOnExit: true }),
    );
    expect(background.details?.status).toBe("running");
    const holder = idOf(background);

    const second = await executeNodeShellCommand(params({ command: "Get-Date" }));
    const [first, sent] = node.runs();
    expect(first.params.shellSessionKey).toBe(CHAT_KEY);
    // A key of its own, named after the chat, sent with the chat shell's
    // working directory and shell so the command starts where it is expected.
    expect(sent.params).toMatchObject({
      shellSessionKey: `${CHAT_KEY}#${idOf(second)}`,
      cwd: "C:\\work",
      shell: "pwsh",
      mode: "run",
    });
    expect(second.details?.status).toBe("completed");
    const text = textOf(second);
    expect(text).toContain(
      `Ran in a one-off shell: this chat's shell on Frank's PC is still running session ${holder}`,
    );
    expect(text).toContain("Start-Sleep 600");
    expect(text).toContain("does not carry into the chat's shell");
    expect(text).toContain(`process poll sessionId=${holder}`);
    expect(text).toContain("stdout:\nThursday 12 November 2026");

    await settle();
    expect(node.closes()).toEqual([`${CHAT_KEY}#${idOf(second)}`]);
    // The background run is untouched: still running, in the chat's shell.
    expect(getSession(holder)?.exited).toBe(false);
  });

  it("goes back to the chat's own shell once the background command has ended", async () => {
    const node = computer((call) =>
      call.params.mode === "start" ? startedAck(call) : { payload: finished(String(call.params.runId)) },
    );
    const background = await executeNodeShellCommand(params({ command: "Start-Sleep 600", startRequested: true }));
    const holder = idOf(background);
    expect(deliverNodeShellExit(holder, finished(holder))).toBe(true);

    const next = await executeNodeShellCommand(params({ command: "Get-Date" }));
    expect(node.runs().at(-1)?.params.shellSessionKey).toBe(CHAT_KEY);
    expect(textOf(next)).not.toContain("one-off shell");
    await settle();
    expect(node.closes()).toEqual([]);
  });

  it("goes back to the chat's own shell once the background command is killed", async () => {
    const node = computer((call) =>
      call.params.mode === "start" ? startedAck(call) : { payload: finished(String(call.params.runId)) },
    );
    const background = await executeNodeShellCommand(params({ command: "Start-Sleep 600", startRequested: true }));
    const killed = await getSession(idOf(background))?.remoteKill?.();
    expect(killed?.ok).toBe(true);
    expect(node.closes()).toEqual([CHAT_KEY]);

    await executeNodeShellCommand(params({ command: "Get-Date" }));
    expect(node.runs().at(-1)?.params.shellSessionKey).toBe(CHAT_KEY);
  });

  it("closes a one-off shell that went to the background only when its command ends, and a kill closes only it", async () => {
    const node = computer((call) => startedAck(call));
    await executeNodeShellCommand(params({ command: "Start-Sleep 600", startRequested: true }));
    const sideRun = await executeNodeShellCommand(params({ command: "npm run build", startRequested: true }));
    const sideKey = `${CHAT_KEY}#${idOf(sideRun)}`;
    expect(node.runs()[1].params.shellSessionKey).toBe(sideKey);
    expect(textOf(sideRun)).toContain("Ran in a one-off shell");
    await settle();
    // Still running: closing now would kill it.
    expect(node.closes()).toEqual([]);

    const killed = await getSession(idOf(sideRun))?.remoteKill?.();
    expect(killed?.message).toContain("the chat's own shell was not touched");
    expect(node.closes()).toEqual([sideKey]);
    // The exit the kill causes does not close it a second time.
    deliverNodeShellExit(idOf(sideRun), finished(idOf(sideRun), { ok: false, exitCode: null }));
    await settle();
    expect(node.closes()).toEqual([sideKey]);
  });

  it("closes a backgrounded one-off shell when its command ends by itself", async () => {
    const node = computer((call) => startedAck(call));
    await executeNodeShellCommand(params({ command: "Start-Sleep 600", startRequested: true }));
    const sideRun = await executeNodeShellCommand(params({ command: "npm test", startRequested: true }));
    deliverNodeShellExit(idOf(sideRun), finished(idOf(sideRun)));
    await settle();
    expect(node.closes()).toEqual([`${CHAT_KEY}#${idOf(sideRun)}`]);
  });

  it("gives two commands sent together from one chat a shell each", async () => {
    let answer: ((value: unknown) => void) | undefined;
    const node = computer((call) => {
      if (call.params.shellSessionKey === CHAT_KEY) {
        // The first one is still running when the second is sent.
        return new Promise((resolve) => {
          answer = resolve;
        });
      }
      return { payload: finished(String(call.params.runId)) };
    });
    const first = executeNodeShellCommand(params({ command: "Get-ChildItem -Recurse" }));
    const second = await executeNodeShellCommand(params({ command: "Get-Date" }));
    expect(node.runs().map((call) => call.params.shellSessionKey)).toEqual([CHAT_KEY, `${CHAT_KEY}#${idOf(second)}`]);
    // A waiting run has no session to poll yet, so the note does not offer one.
    expect(textOf(second)).toContain("is still busy with an earlier command (run ");
    expect(textOf(second)).not.toContain("process poll");
    answer?.({ payload: finished("first") });
    await first;
  });

  it("uses the workdir and shell the agent asked for over the chat shell's own", async () => {
    const node = computer((call) =>
      call.params.mode === "start" ? startedAck(call) : { payload: finished(String(call.params.runId)) },
    );
    await executeNodeShellCommand(params({ command: "Start-Sleep 600", startRequested: true }));
    await executeNodeShellCommand(params({ requestedWorkdir: "D:\\other", requestedShell: "powershell" }));
    expect(node.runs()[1].params).toMatchObject({ cwd: "D:\\other", shell: "powershell" });
  });
});

describe("a chat shell this gateway does not know is busy", () => {
  // A current Sidekick: the run in the way started before the gateway
  // restarted, so nothing here holds it, and the computer says so at once.
  it("reruns a waiting command in a one-off shell when the computer answers busy", async () => {
    const node = computer((call) =>
      call.params.shellSessionKey === CHAT_KEY
        ? {
            payload: {
              ...finished(String(call.params.runId)),
              ok: false,
              exitCode: null,
              error: busyError("pre-restart"),
            },
          }
        : { payload: finished(String(call.params.runId)) },
    );
    const result = await executeNodeShellCommand(params());
    const [refused, rerun] = node.runs();
    expect(refused.params.shellSessionKey).toBe(CHAT_KEY);
    expect(rerun.params.shellSessionKey).toBe(`${CHAT_KEY}#${idOf(result)}`);
    // A fresh run id: a late exit for the refused one must not land on it.
    expect(rerun.params.runId).not.toBe(refused.params.runId);
    expect(result.details?.status).toBe("completed");
    expect(textOf(result)).toContain("is still busy with an earlier command (run pre-restart), started 12m ago");
    await settle();
    expect(node.closes()).toEqual([`${CHAT_KEY}#${idOf(result)}`]);
  });

  it("does the same for a streaming command, whose refusal comes back in the ack", async () => {
    const node = computer((call) =>
      call.params.shellSessionKey === CHAT_KEY
        ? {
            payload: {
              ...finished(String(call.params.runId)),
              ok: false,
              exitCode: null,
              started: false,
              error: busyError("pre-restart"),
            },
          }
        : startedAck(call),
    );
    const result = await executeNodeShellCommand(params({ startRequested: true, yieldWindowMs: 0 }));
    expect(result.details?.status).toBe("running");
    expect(node.runs().map((call) => call.params.shellSessionKey)).toEqual([CHAT_KEY, `${CHAT_KEY}#${idOf(result)}`]);
    expect(textOf(result)).toContain("Ran in a one-off shell");
  });

  it("passes the computer's own words on, as a clear failure that is not marked retriable, if even that is busy", async () => {
    computer((call) => ({
      payload: { ...finished(String(call.params.runId)), ok: false, exitCode: null, error: busyError("pre-restart") },
    }));
    const failure = await executeNodeShellCommand(params()).catch((error: Error) => error);
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toContain("busy: run pre-restart");
    expect(message).toContain("this command was not run");
    expect(classifyToolError(message)?.retriable).not.toBe(true);
  });

  // An installed Sidekick from before the busy refusal: it holds the command,
  // and the call never hears back. The issue's exact error text.
  it("words an unanswered start on the chat's shell as what it most likely is, not a retriable timeout", async () => {
    const node = computer(() => {
      throw new Error(
        "gateway timeout after 10000ms\nGateway target: ws://127.0.0.1:18789\nSource: local loopback\nBind: loopback",
      );
    });
    const failure = await executeNodeShellCommand(params({ startRequested: true, yieldWindowMs: 10_000 })).catch(
      (error: Error) => error,
    );
    const message = (failure as Error).message;
    expect(message).toContain("Frank's PC did not answer within 10s");
    expect(message).toContain("Do not send it again as it is");
    expect(message).not.toMatch(/timeout|timed out|try again/i);
    expect(classifyToolError(message)).toBeUndefined();

    // Whether the chat's shell is free is not known, so the next command does
    // not join a queue that may still be holding this one.
    node.calls.length = 0;
    mocks.callGatewayTool.mockImplementation(async (_method: string, _opts: unknown, args: unknown) => {
      const call = args as { command: string; params: Record<string, unknown> };
      node.calls.push({ method: "node.invoke", command: call.command, params: call.params });
      return { payload: finished(String(call.params.runId)) };
    });
    const next = await executeNodeShellCommand(params());
    expect(node.runs()[0].params.shellSessionKey).toBe(`${CHAT_KEY}#${idOf(next)}`);
  });

  it("leaves any other failure of the call as it was", async () => {
    computer(() => {
      throw new Error("gateway closed (1006 abnormal closure (no close frame)): no close reason");
    });
    await expect(executeNodeShellCommand(params())).rejects.toThrow(/^gateway closed \(1006/);
  });
});

// What a runtime from before this change does with the core's answers: it reads
// them through these same unchanged functions, with no routing round a busy
// shell. The documents are the ones the core's dispatcher test pins
// (`crates/dispatch/tests/end_to_end.rs`).
describe("the busy refusal as an older runtime reads it", () => {
  it("is the computer's sentence, word for word, from a waiting run's result", () => {
    const result = parseNodeShellRunResult({
      ...finished("r-third"),
      ok: false,
      exitCode: null,
      error: busyError("r-long"),
    });
    expect(nodeShellRefusal(result?.error, result?.ok)).toBe(busyError("r-long").message);
  });

  it("is the computer's sentence, word for word, from a streaming run's ack", () => {
    const ack = parseNodeShellStartAck({
      ...finished("r-second"),
      ok: false,
      exitCode: null,
      started: false,
      error: busyError("r-long"),
    });
    expect(ack?.started).toBe(false);
    expect(nodeShellRefusal(ack?.error, ack?.started === true ? true : undefined)).toBe(busyError("r-long").message);
  });

  it("is never read as a passing fault", () => {
    expect(classifyToolError(busyError("r-long").message)).toBeUndefined();
  });
});
