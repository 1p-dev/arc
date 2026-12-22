import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import {
  isFinalStreamError,
  NODE_COMMAND_NOT_ALLOWED,
  NODE_NOT_CONNECTED,
  nodeProcessStreamCaller,
} from "../infra/node-process-stream-call.js";
import { SIDEKICK_PROCESS_STREAM_VERBS } from "../infra/sidekick-process-stream.js";
import { sidekickTransportDeps } from "./sidekick-transport-deps.js";

const node = {
  nodeId: "n1",
  connId: "c1",
  client: {} as never,
  displayName: "Sam's server",
  platform: "linux",
  caps: ["sidekick.mode:full-access", "sidekick.process:stream"],
  commands: ["shell.run", ...SIDEKICK_PROCESS_STREAM_VERBS],
  connectedAtMs: 0,
};

function registry(connected = true) {
  return { get: vi.fn(() => (connected ? node : undefined)), invoke: vi.fn(async () => ({ ok: true })) };
}

describe("sidekickTransportDeps", () => {
  it("applies the operator's denyCommands to a stream verb, read on every call", () => {
    let config: PlayerOneConfig = {};
    const deps = sidekickTransportDeps(registry(), () => config);
    expect(deps.allowed?.("n1", "process.stream.write")).toEqual({ ok: true });
    config = { gateway: { nodes: { denyCommands: ["process.stream.write"] } } } as PlayerOneConfig;
    expect(deps.allowed?.("n1", "process.stream.write")).toMatchObject({ ok: false });
    expect(deps.allowed?.("n1", "process.stream.open")).toEqual({ ok: true });
  });

  it("refuses a verb the node did not declare, and any verb for a node that is gone", () => {
    const deps = sidekickTransportDeps(registry(), () => ({}));
    expect(deps.allowed?.("n1", "screen.capture")).toMatchObject({ ok: false });
    const gone = sidekickTransportDeps(registry(false), () => ({}));
    expect(gone.allowed?.("n1", "process.stream.open")).toEqual({
      ok: false,
      reason: "node not connected",
      code: NODE_NOT_CONNECTED,
    });
    expect(gone.connected("n1")).toBe(false);
  });

  // A kill sent once the computer has gone is not the policy's refusal, and
  // must not be logged as one: it was never sent at all.
  it("answers a call for a node that is gone as not connected, sends nothing, and does not wait", async () => {
    const reg = registry(false);
    const deps = sidekickTransportDeps(reg, () => ({}));
    const call = nodeProcessStreamCaller({
      invoke: deps.invoke,
      connected: deps.connected,
      allowed: deps.allowed,
      nodeId: "n1",
      reconnectWindowMs: 60_000,
      ended: () => false,
    });
    // As a stop sends its kill: never waiting for the computer to come back.
    const answer = await call("process.stream.kill", { streamId: "s1", graceMs: 2_000 }, 1_000, {
      waitForComputer: false,
    });
    expect(answer.ok).toBe(false);
    if (answer.ok) {
      return;
    }
    expect(answer.error.code).toBe(NODE_NOT_CONNECTED);
    expect(answer.error.code).not.toBe(NODE_COMMAND_NOT_ALLOWED);
    expect(isFinalStreamError(answer.error)).toBe(true);
    expect(reg.invoke).not.toHaveBeenCalled();
  });

  it("invokes in process with a fresh idempotency key each time", async () => {
    const reg = registry();
    const deps = sidekickTransportDeps(reg, () => ({}));
    await deps.invoke({ nodeId: "n1", command: "process.stream.write", params: {}, timeoutMs: 1_000 });
    await deps.invoke({ nodeId: "n1", command: "process.stream.write", params: {}, timeoutMs: 1_000 });
    const keys = reg.invoke.mock.calls.map(
      (call) => (call as unknown as [{ idempotencyKey: string }])[0].idempotencyKey,
    );
    expect(new Set(keys).size).toBe(2);
    expect(deps.node("n1")).toMatchObject({ displayName: "Sam's server", caps: node.caps });
  });
});
