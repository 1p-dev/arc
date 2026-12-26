import { afterEach, describe, expect, it, vi } from "vitest";

const callGatewayTool = vi.hoisted(() => vi.fn());
vi.mock("./tools/gateway.js", () => ({ callGatewayTool, readGatewayCallOptions: vi.fn(() => ({})) }));

import { resetNodeShellRunsForTests } from "../infra/node-shell-runs.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.js";
import { executeNodeShellCommand } from "./bash-tools.exec-host-node-shell.js";
import { nodeShellRunInFlight, resetNodeShellBusyForTests } from "./bash-tools.exec-node-shell-busy.js";
import { endStoppedRun } from "./bash-tools.exec-node-shell-stop.js";

const CHAT = "agent:main:chat-1";
const DELAYS = { againMs: 1, endsWithinMs: 1 };

afterEach(() => {
  callGatewayTool.mockReset();
  resetNodeShellBusyForTests();
  resetNodeShellRunsForTests();
  resetProcessRegistryForTests();
});

function start(signal: AbortSignal, overrides: Record<string, unknown> = {}) {
  return executeNodeShellCommand({
    node: { nodeId: "pc", connected: true, commands: ["shell.run", "shell.close"], caps: [] },
    command: "sleep 600",
    vaultWorkspaceRoot: "/workspace",
    startRequested: false,
    defaultTimeoutSec: 1_800,
    sessionKey: CHAT,
    notifyOnExit: true,
    warnings: [],
    signal,
    ...overrides,
  } as Parameters<typeof executeNodeShellCommand>[0]);
}

describe("Stop while a command runs on a paired computer", () => {
  it("ends the wait at once, closes the command's shell and gives the chat its shell back", async () => {
    const closed: unknown[] = [];
    let answerRun: ((value: unknown) => void) | undefined;
    callGatewayTool.mockImplementation((_method, _opts, call: { command: string; params: unknown }) => {
      if (call.command === "shell.close") {
        closed.push(call.params);
        answerRun?.({ payload: {} });
        return Promise.resolve({ payload: { closed: true } });
      }
      return new Promise((resolve) => {
        answerRun = resolve;
      });
    });
    const stop = new AbortController();
    const running = start(stop.signal);
    await vi.waitFor(() => expect(answerRun).toBeDefined());
    expect(nodeShellRunInFlight("pc", CHAT)).toBeDefined();

    stop.abort(new Error("stopped by the user"));

    await expect(running).rejects.toThrow("stopped by the user");
    await vi.waitFor(() => expect(nodeShellRunInFlight("pc", CHAT)).toBeUndefined());
    expect(closed).toEqual([{ shellSessionKey: CHAT }]);
  });

  it("sends nothing when the turn was stopped before the command went out", async () => {
    await expect(start(AbortSignal.abort(new Error("stopped")))).rejects.toThrow("stopped");
    expect(callGatewayTool).not.toHaveBeenCalled();
    expect(nodeShellRunInFlight("pc", CHAT)).toBeUndefined();
  });
});

describe("ending a stopped run", () => {
  function ending(params: { call: Promise<unknown>; streams?: boolean; close: () => Promise<unknown> }) {
    const onEnded = vi.fn();
    const onLeft = vi.fn();
    return {
      onEnded,
      onLeft,
      done: endStoppedRun({
        runId: "r",
        nodeId: "pc",
        streams: false,
        onEnded,
        onLeft,
        delays: DELAYS,
        ...params,
      }),
    };
  }

  it("closes again when the computer was just reconnecting", async () => {
    const close = vi.fn().mockRejectedValueOnce(new Error("node not connected")).mockResolvedValue({});
    const { done, onEnded, onLeft } = ending({ call: Promise.resolve(), close });
    await done;
    expect(close).toHaveBeenCalledTimes(2);
    expect(onEnded).toHaveBeenCalledTimes(1);
    expect(onLeft).not.toHaveBeenCalled();
  });

  it("closes a started run after its answer, since the first close can come before the run", async () => {
    const close = vi.fn(async () => ({}));
    let answer: (() => void) | undefined;
    const call = new Promise<void>((resolve) => {
      answer = resolve;
    });
    close.mockImplementationOnce(async () => {
      answer?.();
      return {};
    });
    const { done, onEnded } = ending({ call, streams: true, close });
    await done;
    expect(close).toHaveBeenCalledTimes(2);
    expect(onEnded).toHaveBeenCalledTimes(1);
  });

  it("leaves the shell marked busy when it could not be closed", async () => {
    const close = vi.fn().mockRejectedValue(new Error("node not connected"));
    const { done, onEnded, onLeft } = ending({ call: new Promise(() => {}), close });
    await done;
    expect(onLeft).toHaveBeenCalledTimes(1);
    expect(onEnded).not.toHaveBeenCalled();
  });
});
