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
// runtime reads that answer through. The last block pins that no way out of a
// command, a throw included, leaves the chat's shell claimed for good.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  callGatewayTool: vi.fn(),
  // Steps the exec path takes by itself, made to throw on demand: one before the
  // invoke leaves the gateway, and one once the computer has started the run.
  fault: {
    recordNodeUse: undefined as Error | undefined,
    createStreamScrubber: undefined as Error | undefined,
    // A scrubber that is made but throws on the first chunk it is given.
    scrubberPush: undefined as Error | undefined,
  },
}));

vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: mocks.callGatewayTool,
  readGatewayCallOptions: vi.fn(() => ({})),
}));

vi.mock("../infra/node-usage.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/node-usage.js")>();
  return {
    ...actual,
    recordNodeUse: (...args: Parameters<typeof actual.recordNodeUse>) => {
      if (mocks.fault.recordNodeUse) {
        throw mocks.fault.recordNodeUse;
      }
      return actual.recordNodeUse(...args);
    },
  };
});

vi.mock("../vault/exact-scrub.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../vault/exact-scrub.js")>();
  return {
    ...actual,
    createStreamScrubber: (...args: Parameters<typeof actual.createStreamScrubber>) => {
      if (mocks.fault.createStreamScrubber) {
        throw mocks.fault.createStreamScrubber;
      }
      const pushFault = mocks.fault.scrubberPush;
      if (pushFault) {
        return {
          push: () => {
            throw pushFault;
          },
          flush: () => "",
          matches: 0,
        };
      }
      return actual.createStreamScrubber(...args);
    },
  };
});

import { deliverNodeShellExit, deliverNodeShellOutput, resetNodeShellRunsForTests } from "../infra/node-shell-runs.js";
import type { NodeListNode } from "../shared/node-list-types.js";
import { getFinishedSession, getSession, resetProcessRegistryForTests } from "./bash-process-registry.js";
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
  displayName: "Workstation",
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
    computer: { name: "Workstation", platform: "windows", osVersion: "10.0.22621" },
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
      `the shell for this conversation on Workstation is busy: run ${holder} has been running in the background for ` +
      `12 minutes, and a shell runs one command at a time, so this command was not run. Wait for run ${holder} to ` +
      `finish, poll it with the process tool, or kill it there (sessionId ${holder}) to close that shell, then send ` +
      "this command again.",
    details: { runId: holder, runningMs: 720_000, mode: "start" },
  };
}

type Call = {
  method: string;
  command: string;
  params: Record<string, unknown>;
  /** What the call tells the computer's registry to wait, and what the call itself waits (`node.invoke`). */
  timeoutMs?: number;
  callWaitMs?: number;
};

/**
 * A computer that answers `shell.run` through `answer` and `shell.close` with
 * `{closed}` (or through `closeAnswer`), recording every call.
 */
function computer(answer: (call: Call) => unknown, closeAnswer?: (call: Call) => unknown) {
  const calls: Call[] = [];
  mocks.callGatewayTool.mockImplementation(async (method: string, opts: unknown, args: unknown) => {
    const {
      command,
      params: callParams,
      timeoutMs,
    } = args as { command: string; params: Record<string, unknown>; timeoutMs?: number };
    const call = {
      method,
      command,
      params: callParams,
      timeoutMs,
      callWaitMs: (opts as { timeoutMs?: number }).timeoutMs,
    };
    calls.push(call);
    if (command === "shell.close") {
      return closeAnswer?.(call) ?? { payload: { shellSessionKey: callParams.shellSessionKey, closed: true } };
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
  mocks.fault.recordNodeUse = undefined;
  mocks.fault.createStreamScrubber = undefined;
  mocks.fault.scrubberPush = undefined;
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
      `Ran in a one-off shell: this chat's shell on Workstation is still running session ${holder}`,
    );
    expect(text).toContain("Start-Sleep 600");
    expect(text).toContain("a shell of its own starting in C:\\work, closed when it ends");
    expect(text).not.toContain("default directory");
    expect(text).toContain("does not carry into the chat's shell");
    expect(text).toContain(
      "Anything this command left running in the background ends with this shell; start it again in the chat's own shell when that is free.",
    );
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
    // A waiting run has no session in the registry, so the note gives no run id to poll or stop.
    expect(textOf(second)).toContain("is still busy with an earlier command");
    expect(textOf(second)).toContain("Get-ChildItem -Recurse");
    expect(textOf(second)).not.toContain("(run ");
    expect(textOf(second)).not.toContain("process poll");
    expect(textOf(second)).toContain("cannot be polled or stopped from here");
    expect(textOf(second)).toContain("later commands also run in one-off shells meanwhile");
    expect(textOf(second)).toContain("once it finishes or its time limit passes");
    answer?.({ payload: finished("first") });
    await first;
  });

  it("uses the workdir and shell the agent asked for over the chat shell's own", async () => {
    const node = computer((call) =>
      call.params.mode === "start" ? startedAck(call) : { payload: finished(String(call.params.runId)) },
    );
    await executeNodeShellCommand(params({ command: "Start-Sleep 600", startRequested: true }));
    const second = await executeNodeShellCommand(
      params({ requestedWorkdir: "D:\\other", requestedShell: "powershell" }),
    );
    expect(node.runs()[1].params).toMatchObject({ cwd: "D:\\other", shell: "powershell" });
    // The note names where the shell really starts, not where the chat's shell was.
    expect(textOf(second)).toContain("a shell of its own starting in D:\\other, closed when it ends");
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
    expect(textOf(result)).toContain("is still busy with an earlier command, started 12m ago");
    expect(textOf(result)).not.toContain("pre-restart");
    expect(textOf(result)).toContain("cannot be polled or stopped from here");
    expect(textOf(result)).toContain("later commands also run in one-off shells meanwhile");
    expect(textOf(result)).toContain("once it finishes or its time limit passes");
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
    expect(message).toContain("Workstation did not answer within 10s");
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
    // The busy note omits the unreachable run id instead of pointing at a name `process` cannot stop.
    expect(textOf(next)).toContain("is still busy with an earlier command");
    expect(textOf(next)).toContain("Get-Date");
    expect(textOf(next)).not.toContain("(run ");
    expect(textOf(next)).toContain("cannot be polled or stopped from here");
    expect(textOf(next)).toContain("later commands also run in one-off shells meanwhile");
  });

  it("names the computer on an unanswered one-off shell too, instead of blaming the gateway", async () => {
    const node = computer(() => {
      throw new Error(
        "gateway timeout after 10000ms\nGateway target: ws://127.0.0.1:18789\nSource: local loopback\nBind: loopback",
      );
    });
    // First call claims the chat's shell and goes unanswered.
    await expect(executeNodeShellCommand(params({ startRequested: true, yieldWindowMs: 10_000 }))).rejects.toThrow(
      "Workstation did not answer within 10s",
    );

    // Follow-up call routes to a one-off shell while the computer is still asleep.
    const secondFailure = await executeNodeShellCommand(params({ startRequested: true, yieldWindowMs: 10_000 })).catch(
      (error: Error) => error,
    );
    const secondMessage = (secondFailure as Error).message;
    expect(secondMessage).toContain("exec host=node: Workstation did not answer within 10s");
    expect(secondMessage).toContain("asleep, offline, or slow to answer");
    expect(secondMessage).toContain("may still have reached it");
    expect(secondMessage).not.toContain("gateway timeout");
    expect(secondMessage).not.toContain("Gateway target");
    expect(secondMessage).not.toContain("earlier command");
    expect(classifyToolError(secondMessage)).toBeUndefined();

    // NodeRegistry's own TIMEOUT error on a one-off shell is rewritten the same way.
    mocks.callGatewayTool.mockRejectedValueOnce(
      new Error("TIMEOUT: Workstation did not answer within 10s. It may be asleep, offline, or busy."),
    );
    const thirdFailure = await executeNodeShellCommand(params({ startRequested: true, yieldWindowMs: 10_000 })).catch(
      (error: Error) => error,
    );
    const thirdMessage = (thirdFailure as Error).message;
    expect(thirdMessage).toContain("exec host=node: Workstation did not answer within 10s");
    expect(thirdMessage).not.toMatch(/timeout|timed out|try again/i);
    expect(classifyToolError(thirdMessage)).toBeUndefined();
    await settle();
    expect(node.closes()).toEqual([]);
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

describe("a one-off shell whose start directory is not known", () => {
  // After a gateway restart, or before the chat's shell has reported a working
  // directory, there is nothing to start the one-off shell in.
  function busyAfterRestart() {
    return computer((call) =>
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
  }

  it("says it starts in the computer's default directory, so an earlier cd does not apply", async () => {
    const node = busyAfterRestart();
    const result = await executeNodeShellCommand(params());
    expect(node.runs()[1].params.cwd).toBeUndefined();
    const text = textOf(result);
    expect(text).toContain(
      "a shell of its own starting in the computer's default directory, not where the chat's shell is",
    );
    expect(text).toContain("an earlier cd does not apply; pass workdir to start elsewhere");
    expect(text).not.toContain("starting in C:\\work");
  });

  it("names the workdir the agent passed rather than claiming the default directory", async () => {
    const node = busyAfterRestart();
    const result = await executeNodeShellCommand(params({ requestedWorkdir: "D:\\other" }));
    expect(node.runs()[1].params.cwd).toBe("D:\\other");
    expect(textOf(result)).toContain("a shell of its own starting in D:\\other, closed when it ends");
    expect(textOf(result)).not.toContain("default directory");
  });
});

// Every way out of a command ends its route, whatever threw. Two throws are
// different: one before the invoke leaves the gateway means nothing reached the
// computer, and one after it has started the run means a command is going with
// nobody listening. That one is stopped with `shell.close`, as `process kill`
// does, rather than left claiming a shell it may be holding.
describe("a throw on the way through a command does not leave its shell claimed", () => {
  const BROKEN = "internal ledger fault: ECONNRESET while reading the store";

  it("gives the chat's shell back when a step before the invoke throws, and sends nothing", async () => {
    const node = computer((call) => ({ payload: finished(String(call.params.runId)) }));
    mocks.fault.recordNodeUse = new Error(BROKEN);
    await expect(executeNodeShellCommand(params({ startRequested: true }))).rejects.toThrow(BROKEN);
    expect(node.calls).toEqual([]);

    mocks.fault.recordNodeUse = undefined;
    const next = await executeNodeShellCommand(params());
    expect(node.runs()).toHaveLength(1);
    expect(node.runs()[0].params.shellSessionKey).toBe(CHAT_KEY);
    expect(textOf(next)).not.toContain("one-off shell");
  });

  // Passes with or without the settle, as an unsettled one-off route sends no
  // close either: it pins that the settle is `closed: true` and not a plain one.
  it("drops a one-off key whose command never left without closing a shell that was never opened", async () => {
    const node = computer((call) =>
      call.params.mode === "start" ? startedAck(call) : { payload: finished(String(call.params.runId)) },
    );
    const background = await executeNodeShellCommand(params({ command: "Start-Sleep 600", startRequested: true }));
    mocks.fault.recordNodeUse = new Error(BROKEN);
    await expect(executeNodeShellCommand(params())).rejects.toThrow(BROKEN);
    await settle();
    expect(node.runs()).toHaveLength(1);
    expect(node.closes()).toEqual([]);
    // The background run still holds the chat's shell: that claim is its own.
    expect(getSession(idOf(background))?.exited).toBe(false);
  });

  it("stops a started command in the chat's shell with shell.close and says the shell was reset", async () => {
    const node = computer((call) => startedAck(call));
    const fault = new Error(BROKEN);
    mocks.fault.createStreamScrubber = fault;
    const failure = await executeNodeShellCommand(params({ command: "npm run dev", startRequested: true })).catch(
      (error: Error) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toContain("The command was stopped and this chat's shell there was reset");
    expect(message).toContain("check before sending it again");
    // Not the fault's own words: they could read as a passing fault to retry.
    expect(message).not.toContain("ECONNRESET");
    expect((failure as Error).cause).toBe(fault);
    expect(classifyToolError(message)).toBeUndefined();
    expect(node.closes()).toEqual([CHAT_KEY]);

    // No session is left behind for an id the agent was never given, and the
    // exit the close causes is dropped.
    const runId = String(node.runs()[0].params.runId);
    expect(getSession(runId)).toBeUndefined();
    expect(getFinishedSession(runId)).toBeUndefined();
    expect(deliverNodeShellExit(runId, finished(runId))).toBe(false);

    // The chat's shell is free again: the next command uses it.
    mocks.fault.createStreamScrubber = undefined;
    const next = await executeNodeShellCommand(params());
    expect(node.runs().at(-1)?.params.shellSessionKey).toBe(CHAT_KEY);
    expect(textOf(next)).not.toContain("one-off shell");
  });

  it("stops a started command whose early output cannot be replayed to its listener", async () => {
    // Output that beats the ack is held and replayed when the listener attaches,
    // which is a step of its own that can throw.
    const node = computer((call) => {
      if (call.params.mode === "start") {
        expect(deliverNodeShellOutput(String(call.params.runId), "stdout", "early\n")).toBe(true);
        return startedAck(call);
      }
      return { payload: finished(String(call.params.runId)) };
    });
    const fault = new Error(BROKEN);
    mocks.fault.scrubberPush = fault;
    const failure = await executeNodeShellCommand(params({ command: "npm run dev", startRequested: true })).catch(
      (error: Error) => error,
    );
    expect((failure as Error).message).toContain("The command was stopped and this chat's shell there was reset");
    expect((failure as Error).cause).toBe(fault);
    expect(node.closes()).toEqual([CHAT_KEY]);
    expect(getSession(String(node.runs()[0].params.runId))).toBeUndefined();

    mocks.fault.scrubberPush = undefined;
    await executeNodeShellCommand(params());
    expect(node.runs().at(-1)?.params.shellSessionKey).toBe(CHAT_KEY);
  });

  it("stops a started one-off command by closing its own key, and leaves the chat's shell alone", async () => {
    const node = computer((call) => startedAck(call));
    const background = await executeNodeShellCommand(params({ command: "Start-Sleep 600", startRequested: true }));
    mocks.fault.createStreamScrubber = new Error(BROKEN);
    const failure = await executeNodeShellCommand(params({ command: "npm run build", startRequested: true })).catch(
      (error: Error) => error,
    );
    const message = (failure as Error).message;
    expect(message).toContain("The command was stopped and the one-off shell it ran in was closed");
    expect(message).toContain("this chat's own shell was not touched");
    expect(classifyToolError(message)).toBeUndefined();
    const [, sent] = node.runs();
    expect(sent.params.shellSessionKey).toMatch(new RegExp(`^${CHAT_KEY}#`));
    await settle();
    // Closed once, by the stop, and not again by the route ending.
    expect(node.closes()).toEqual([String(sent.params.shellSessionKey)]);
    expect(getSession(String(sent.params.runId))).toBeUndefined();
    expect(getSession(idOf(background))?.exited).toBe(false);
  });

  it("keeps the chat's shell claimed, and says the command may still run, when it could not be stopped", async () => {
    const node = computer(
      (call) => startedAck(call),
      () => {
        throw new Error("gateway closed (1006 abnormal closure (no close frame)): no close reason");
      },
    );
    mocks.fault.createStreamScrubber = new Error(BROKEN);
    const failure = await executeNodeShellCommand(params({ command: "npm run dev", startRequested: true })).catch(
      (error: Error) => error,
    );
    const message = (failure as Error).message;
    expect(message).toContain("could not be stopped either, so it may still be running in this chat's shell there");
    expect(message).toContain("Do not send the command again as it is");
    expect(classifyToolError(message)).toBeUndefined();

    // Whether the shell is free is not known, so the next command goes beside it.
    mocks.fault.createStreamScrubber = undefined;
    const next = await executeNodeShellCommand(params());
    expect(node.runs().at(-1)?.params.shellSessionKey).toBe(`${CHAT_KEY}#${idOf(next)}`);
  });
});

describe("asking for another shell on a paired computer", () => {
  function mismatchError(running: string, wanted: string) {
    return {
      code: "SIDEKICK_SHELL_MISMATCH",
      message: `session is running ${running}; close it with shell.close before asking for ${wanted}`,
    };
  }

  it("runs directly in a one-off shell when the asked shell differs from the chat's open shell, and keeps the chat shell as it was", async () => {
    const node = computer((call) => ({
      payload: finished(String(call.params.runId), {
        shell: { name: typeof call.params.shell === "string" ? call.params.shell : "pwsh", version: "5.1" },
        session: {
          state: "new",
          cwd: typeof call.params.cwd === "string" ? call.params.cwd : "C:\\work",
        },
      }),
    }));
    await executeNodeShellCommand(params({ command: "Set-Location C:\\work" }));
    expect(node.runs()[0].params.shellSessionKey).toBe(CHAT_KEY);

    const other = await executeNodeShellCommand(
      params({ command: "$PSVersionTable.PSVersion", requestedShell: "powershell" }),
    );
    expect(node.runs()).toHaveLength(2);
    const sent = node.runs()[1];
    expect(sent.params).toMatchObject({
      shellSessionKey: `${CHAT_KEY}#${idOf(other)}`,
      shell: "powershell",
      cwd: "C:\\work",
      mode: "run",
    });
    expect(other.details?.status).toBe("completed");
    const text = textOf(other);
    expect(text).toContain("Ran in a one-off powershell shell");
    expect(text).toContain("this chat's shell on Workstation is running pwsh");
    expect(text).toContain("starting in C:\\work, closed when it ends");
    expect(text).toContain("does not carry into the chat's shell");
    expect(text).toContain(
      "Anything this command left running in the background ends with this shell; start it again in the chat's own shell when that is free.",
    );
    expect(text).toContain("The chat's shell is as it was.");
    await settle();
    expect(node.closes()).toEqual([`${CHAT_KEY}#${idOf(other)}`]);

    // The next plain command still uses the chat's own shell, untouched.
    const next = await executeNodeShellCommand(params({ command: "Get-Date" }));
    expect(node.runs()[2].params.shellSessionKey).toBe(CHAT_KEY);
    expect(textOf(next)).not.toContain("one-off");
  });

  it("reuses the chat's own shell when the asked shell matches the open one", async () => {
    const node = computer((call) => ({ payload: finished(String(call.params.runId)) }));
    await executeNodeShellCommand(params({ command: "Get-Date" }));
    const same = await executeNodeShellCommand(params({ command: "Get-Date", requestedShell: "pwsh" }));
    expect(node.runs()[1].params.shellSessionKey).toBe(CHAT_KEY);
    expect(textOf(same)).not.toContain("one-off");
    await settle();
    expect(node.closes()).toEqual([]);
  });

  it("reruns a waiting command in a one-off shell when the computer answers SIDEKICK_SHELL_MISMATCH after a restart", async () => {
    const node = computer((call) =>
      call.params.shellSessionKey === CHAT_KEY
        ? {
            payload: {
              ...finished(String(call.params.runId)),
              ok: false,
              exitCode: null,
              shell: { name: "pwsh", version: "7.6.9" },
              session: { state: "reused", idleTimeoutMs: 1_800_000, cwd: "C:\\work" },
              error: mismatchError("pwsh", "powershell"),
            },
          }
        : {
            payload: finished(String(call.params.runId), {
              shell: { name: "powershell", version: "5.1" },
            }),
          },
    );

    const result = await executeNodeShellCommand(
      params({ command: "$PSVersionTable.PSVersion", requestedShell: "powershell" }),
    );
    const [refused, rerun] = node.runs();
    expect(refused.params.shellSessionKey).toBe(CHAT_KEY);
    expect(rerun.params).toMatchObject({
      shellSessionKey: `${CHAT_KEY}#${idOf(result)}`,
      shell: "powershell",
      cwd: "C:\\work",
    });
    expect(rerun.params.runId).not.toBe(refused.params.runId);
    expect(result.details?.status).toBe("completed");
    expect(textOf(result)).toContain("Ran in a one-off powershell shell");
    expect(textOf(result)).toContain("is running pwsh");
    expect(textOf(result)).toContain("starting in C:\\work");
    await settle();
    expect(node.closes()).toEqual([`${CHAT_KEY}#${idOf(result)}`]);

    // Remembered from the mismatch: the next call for powershell goes straight to a one-off shell.
    const again = await executeNodeShellCommand(params({ command: "Get-Host", requestedShell: "powershell" }));
    expect(node.runs()).toHaveLength(3);
    expect(node.runs()[2].params.shellSessionKey).toBe(`${CHAT_KEY}#${idOf(again)}`);
  });

  it("does the same for a streaming command whose SIDEKICK_SHELL_MISMATCH arrives in the start ack", async () => {
    const node = computer((call) =>
      call.params.shellSessionKey === CHAT_KEY
        ? {
            payload: {
              ...finished(String(call.params.runId)),
              ok: false,
              exitCode: null,
              started: false,
              shell: { name: "zsh", version: "5.9" },
              session: { state: "reused", idleTimeoutMs: 1_800_000, cwd: "/Users/operator/proj" },
              error: mismatchError("zsh", "bash"),
            },
          }
        : {
            payload: {
              runId: call.params.runId,
              started: true,
              shell: { name: "bash", version: "5.2" },
              session: { state: "new", idleTimeoutMs: 1_800_000, cwd: "/Users/operator/proj" },
            },
          },
    );

    const result = await executeNodeShellCommand(
      params({
        node: { ...SIDEKICK, displayName: "Studio", platform: "darwin" },
        command: "bash-script.sh",
        requestedShell: "bash",
        startRequested: true,
        yieldWindowMs: 0,
      }),
    );
    expect(result.details?.status).toBe("running");
    const sideKey = `${CHAT_KEY}#${idOf(result)}`;
    expect(node.runs().map((call) => call.params.shellSessionKey)).toEqual([CHAT_KEY, sideKey]);
    expect(textOf(result)).toContain("Ran in a one-off bash shell");
    expect(textOf(result)).toContain("is running zsh");
    await settle();
    expect(node.closes()).toEqual([]);

    deliverNodeShellExit(idOf(result), finished(idOf(result), { shell: { name: "bash", version: "5.2" } }));
    await settle();
    expect(node.closes()).toEqual([sideKey]);
  });

  it("honors requestedWorkdir and says default directory when the chat shell cwd is unknown", async () => {
    const node = computer((call) =>
      call.params.shellSessionKey === CHAT_KEY
        ? {
            payload: {
              ...finished(String(call.params.runId)),
              ok: false,
              exitCode: null,
              shell: { name: "pwsh", version: "7.6.9" },
              session: { state: "reused", idleTimeoutMs: 1_800_000 },
              error: mismatchError("pwsh", "cmd"),
            },
          }
        : { payload: finished(String(call.params.runId), { shell: { name: "cmd" } }) },
    );

    const noDir = await executeNodeShellCommand(params({ command: "dir", requestedShell: "cmd" }));
    expect(node.runs()[1].params.cwd).toBeUndefined();
    expect(textOf(noDir)).toContain("starting in the computer's default directory");

    const withDir = await executeNodeShellCommand(
      params({ command: "dir", requestedShell: "cmd", requestedWorkdir: "D:\\temp" }),
    );
    expect(node.runs()[2].params.cwd).toBe("D:\\temp");
    expect(textOf(withDir)).toContain("starting in D:\\temp, closed when it ends");
  });
});

describe("the wait for a command's start on a paired computer", () => {
  /** A computer whose command ends before its acknowledgement is read, so a yield window never has to run out. */
  function computerThatEndsAtOnce() {
    return computer((call) => {
      deliverNodeShellExit(String(call.params.runId), finished(String(call.params.runId)));
      return startedAck(call);
    });
  }

  it.each([
    ["no window is given", undefined, 20_000],
    ["the default window of 10s is given", 10_000, 20_000],
    ["a window of 25s is given", 25_000, 25_000],
    ["a window of 45s is given", 45_000, 30_000],
    ["the command is a background one", 0, 20_000],
  ])("waits as long as the window allows, between 20s and 30s, when %s", async (_case, yieldWindowMs, waited) => {
    const node = computerThatEndsAtOnce();
    await executeNodeShellCommand(params({ startRequested: true, yieldWindowMs }));
    const [start] = node.runs();
    expect(start.params.mode).toBe("start");
    expect(start.timeoutMs).toBe(waited);
    expect(start.callWaitMs).toBe(waited);
  });

  it("keeps a waiting run's own time, which has no start to wait for", async () => {
    const node = computer((call) => ({ payload: finished(String(call.params.runId)) }));
    await executeNodeShellCommand(params({ timeoutSec: 60 }));
    await executeNodeShellCommand(params({ timeoutSec: 2 }));
    await executeNodeShellCommand(params());
    expect(node.runs().map((call) => call.params.mode)).toEqual(["run", "run", "run"]);
    expect(node.runs().map((call) => call.timeoutMs)).toEqual([65_000, 10_000, 65_000]);
  });

  it("still fails at once for a computer that is not connected, and sends nothing a second time", async () => {
    const node = computer(() => {
      throw new Error("node not connected");
    });
    await expect(executeNodeShellCommand(params({ startRequested: true, yieldWindowMs: 45_000 }))).rejects.toThrow(
      "node not connected",
    );
    expect(node.runs()).toHaveLength(1);
  });

  it("ends the call when the turn is stopped during the longer wait", async () => {
    let answerRun: ((value: unknown) => void) | undefined;
    mocks.callGatewayTool.mockImplementation((_method: string, _opts: unknown, call: { command: string }) => {
      if (call.command === "shell.close") {
        answerRun?.({ payload: {} });
        return Promise.resolve({ payload: { closed: true } });
      }
      return new Promise((resolve) => {
        answerRun = resolve;
      });
    });
    const stop = new AbortController();
    const running = executeNodeShellCommand(
      params({ startRequested: true, yieldWindowMs: 45_000, signal: stop.signal }),
    );
    await vi.waitFor(() => expect(answerRun).toBeDefined());
    expect(mocks.callGatewayTool.mock.calls[0][1]).toEqual({ timeoutMs: 30_000 });

    stop.abort(new Error("stopped by the user"));
    await expect(running).rejects.toThrow("stopped by the user");
  });

  it("names the time it really waited when the computer does not answer", async () => {
    computer(() => {
      throw new Error("Workstation did not answer within 20s. It may be asleep, offline, or busy; check it first.");
    });
    await expect(executeNodeShellCommand(params({ startRequested: true, yieldWindowMs: 10_000 }))).rejects.toThrow(
      "Workstation did not answer within 20s",
    );
  });

  it.each([
    [10_000, "20s"],
    [45_000, "30s"],
  ])("names the wait of its own when the gateway's answer has no time (window %i)", async (yieldWindowMs, waited) => {
    computer(() => {
      throw new Error("node invoke timed out");
    });
    const failure = await executeNodeShellCommand(params({ startRequested: true, yieldWindowMs })).catch(
      (error: Error) => error,
    );
    expect((failure as Error).message).toContain(`Workstation did not answer within ${waited}`);
  });

  it("keeps ten seconds for closing a shell, after a command and for a stop", async () => {
    const node = computer((call) =>
      call.params.mode === "start" ? startedAck(call) : { payload: finished(String(call.params.runId)) },
    );
    const background = await executeNodeShellCommand(
      params({ command: "Start-Sleep 600", startRequested: true, yieldWindowMs: 0 }),
    );
    // The one-off shell of a second command is closed when that command ends.
    await executeNodeShellCommand(params({ command: "Get-Date" }));
    await settle();
    // And `process kill` closes the chat's own shell.
    await getSession(idOf(background))?.remoteKill?.();
    const closes = node.calls.filter((call) => call.command === "shell.close");
    expect(closes).toHaveLength(2);
    expect(closes.map((call) => [call.timeoutMs, call.callWaitMs])).toEqual([
      [10_000, 10_000],
      [10_000, 10_000],
    ]);
  });
});
