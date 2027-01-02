import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecuteNodeHostCommandParams } from "../agents/bash-tools.exec-host-node.js";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { DEFAULT_EXEC_APPROVAL_TIMEOUT_MS, loadExecApprovals, saveExecApprovals } from "../infra/exec-approvals.js";
import { resetNodeRunReportsForTests } from "../infra/node-run-reports.js";
import { captureEnv } from "../test-utils/env.js";
import { buildSystemRunPreparePayload } from "../test-utils/system-run-prepare-payload.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { GatewayClient } from "./client.js";
import { ExecApprovalManager } from "./exec-approval-manager.js";
import { connectOk, installGatewayTestHooks, rpcReq, startServerWithClient } from "./test-helpers.js";

/**
 * How long a command on a paired computer is waited for (`agents/bash-tools.exec-host-node.ts`): the real exec path,
 * gateway and sockets, with a stand-in computer that answers when the test says. Only `setTimeout` is played. Also how
 * often its result is reported: the computer sends an event as well as its answer (`infra/node-run-reports.ts`).
 */

const followups = vi.hoisted(() => ({ send: vi.fn(async (_params: unknown) => {}) }));

vi.mock("../agents/bash-tools.exec-approval-followup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/bash-tools.exec-approval-followup.js")>()),
  sendExecApprovalFollowup: followups.send,
}));

const notices = vi.hoisted(() => ({
  deliver: vi.fn(async (_params: { input: { type: string; text: string } }) => ({
    deliveryId: "delivery-1",
    status: "queued" as const,
  })),
}));

vi.mock("../agents/session-input/system-delivery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/session-input/system-delivery.js")>()),
  deliverSystemSessionInput: notices.deliver,
}));

const { executeNodeHostCommand } = await import("../agents/bash-tools.exec-host-node.js");

installGatewayTestHooks({ scope: "suite" });

const SECOND = 1_000;
/** A real wait: starting the server and a socket handshake on a busy machine. */
const REAL_WAIT_MS = 10_000;

type Started = Awaited<ReturnType<typeof startServerWithClient>>;
type Invoke = { id: string; nodeId: string; command: string; paramsJSON?: string | null };

let started: Started;
let computer: GatewayClient;
let envSnapshot: ReturnType<typeof captureEnv>;
/** The `system.run` requests the computer holds, unanswered. */
let held: Invoke[];

async function connectComputer(port: number): Promise<GatewayClient> {
  // Its own identity: the default one is the gateway's own, already paired as an operator, and is refused as a computer.
  const deviceIdentity = loadOrCreateDeviceIdentity(
    path.join(process.env.PLAYER_ONE_STATE_DIR ?? "", "test-device-identities", "stand-in-computer.json"),
  );
  return await new Promise<GatewayClient>((resolve, reject) => {
    let lastError = "no error reported";
    const timer = setTimeout(
      () => reject(new Error(`the stand-in computer did not connect: ${lastError}`)),
      REAL_WAIT_MS,
    );
    const client = new GatewayClient({
      url: `ws://127.0.0.1:${port}`,
      connectDelayMs: 2_000,
      token: "secret",
      role: "node",
      clientName: GATEWAY_CLIENT_NAMES.NODE_HOST,
      clientVersion: "1.0.0",
      platform: "linux",
      mode: GATEWAY_CLIENT_MODES.NODE,
      scopes: [],
      commands: ["system.run", "system.run.prepare"],
      deviceIdentity,
      onConnectError: (err) => {
        lastError = err.message;
      },
      onHelloOk: () => {
        clearTimeout(timer);
        resolve(client);
      },
      onEvent: (event) => {
        if (event.event !== "node.invoke.request") {
          return;
        }
        const invoke = event.payload as Invoke;
        if (invoke.command === "system.run") {
          held.push(invoke);
          return;
        }
        const asked = JSON.parse(invoke.paramsJSON ?? "{}") as Record<string, unknown>;
        void answer(invoke, buildSystemRunPreparePayload(asked).payload);
      },
    });
    client.start();
  });
}

async function answer(invoke: Invoke, payload: Record<string, unknown>): Promise<void> {
  await computer.request("node.invoke.result", {
    id: invoke.id,
    nodeId: invoke.nodeId,
    ok: true,
    payloadJSON: JSON.stringify(payload),
  });
}

/**
 * The event a computer sends when a command ends, before its answer; `over` changes what it says. It keeps quiet when
 * the request asked for that. Resolves once the gateway has taken it.
 */
async function tellFinished(invoke: Invoke, over: Record<string, unknown> = {}): Promise<void> {
  const { runId, sessionKey, suppressNotifyOnExit } = JSON.parse(invoke.paramsJSON ?? "{}") as Record<string, unknown>;
  const ended = { exitCode: 0, timedOut: false, output: "all built" };
  await computer.request("node.event", {
    event: "exec.finished",
    payloadJSON: JSON.stringify({ sessionKey, runId, suppressNotifyOnExit, host: "node", ...ended, ...over }),
  });
}

/** The notices about commands that reached the chat. */
function commandNotices(): string[] {
  const inputs = notices.deliver.mock.calls.map(([sent]) => sent.input);
  return inputs.filter((input) => input.type === "exec-event").map((input) => input.text);
}

function run(params: Partial<ExecuteNodeHostCommandParams>) {
  return executeNodeHostCommand({
    command: "make all",
    workdir: "/tmp",
    vaultWorkspaceRoot: "/tmp",
    env: {},
    maxOutputBytes: 10_000,
    startRequested: false,
    notifyOnExit: true,
    security: "full",
    ask: "off",
    defaultTimeoutSec: 1_800,
    approvalRunningNoticeMs: 0,
    warnings: [],
    configuredHost: "node",
    attended: true,
    sessionKey: "agent:main:main",
    notifySessionKey: "agent:main:main",
    ...params,
  });
}

/** The one command the computer was asked to run. */
async function asked(): Promise<Invoke> {
  await vi.waitFor(() => expect(held).toHaveLength(1), { timeout: REAL_WAIT_MS });
  const invoke = held[0];
  if (!invoke) {
    throw new Error("the computer was asked to run nothing");
  }
  return invoke;
}

/** Whether a call has settled, and how. */
function watch<T>(call: Promise<T>) {
  const state: { value?: T; error?: string } = {};
  const settled = call.then(
    (value) => {
      state.value = value;
    },
    (error: unknown) => {
      state.error = error instanceof Error ? error.message : String(error);
    },
  );
  return { state, settled };
}

const finished = { exitCode: 0, timedOut: false, success: true, stdout: "all built", stderr: "", error: null };

beforeAll(async () => {
  envSnapshot = captureEnv(["PLAYER_ONE_GATEWAY_PORT", "PLAYER_ONE_GATEWAY_TOKEN", "PLAYER_ONE_GATEWAY_LISTEN_URL"]);
  delete process.env.PLAYER_ONE_GATEWAY_LISTEN_URL;
  held = [];
  started = await startServerWithClient("secret");
  process.env.PLAYER_ONE_GATEWAY_PORT = String(started.port);
  await connectOk(started.ws);
  computer = await connectComputer(started.port);
});

afterAll(async () => {
  computer.stop();
  started.ws.close();
  await started.server.close();
  envSnapshot.restore();
});

beforeEach(() => {
  held = [];
  followups.send.mockClear();
  notices.deliver.mockClear();
  resetNodeRunReportsForTests();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
});

afterEach(() => {
  vi.useRealTimers();
});

/** Approves the command and returns what the computer was asked once it runs. */
async function approved(params: Partial<ExecuteNodeHostCommandParams>): Promise<Invoke> {
  const pending = await run({ ask: "always", ...params });
  const { approvalId } = pending.details as { approvalId?: string };
  const resolved = await rpcReq(started.ws, "exec.approval.resolve", { id: approvalId, decision: "allow-once" });
  expect(resolved.ok).toBe(true);
  return await asked();
}

/** The follow-up an approved command's result comes in. */
async function report(): Promise<string> {
  await vi.waitFor(() => expect(followups.send).toHaveBeenCalled(), { timeout: REAL_WAIT_MS });
  expect(followups.send).toHaveBeenCalledOnce();
  return JSON.stringify(followups.send.mock.calls[0]?.[0]);
}

describe("an approved command on a paired computer", () => {
  it.each([
    ["with no limit of its own", {}],
    ["started in the background", { startRequested: true }],
    ["with a limit", { timeoutSec: 120 }],
  ])("reports its output after 40 seconds, %s", async (_name, params) => {
    const invoke = await approved(params);
    await vi.advanceTimersByTimeAsync(40 * SECOND);
    expect(followups.send).not.toHaveBeenCalled();

    await answer(invoke, finished);
    expect(await report()).toContain("all built");
  });

  it("reports its output after 40 seconds when nobody answered the card and the computer decides by its own list", async () => {
    const before = loadExecApprovals();
    saveExecApprovals({ ...before, defaults: { ...before.defaults, askFallback: "allowlist" } });
    const awaitDecision = vi.spyOn(ExecApprovalManager.prototype, "awaitDecision");
    try {
      await run({ ask: "always" });
      // The card is waited for on a connection of its own: moving the clock before it is made times the connection out.
      await vi.waitFor(() => expect(awaitDecision).toHaveBeenCalled(), { timeout: REAL_WAIT_MS });
      await vi.advanceTimersByTimeAsync(DEFAULT_EXEC_APPROVAL_TIMEOUT_MS + SECOND);
      const invoke = await asked();
      await vi.advanceTimersByTimeAsync(40 * SECOND);
      expect(followups.send).not.toHaveBeenCalled();

      await answer(invoke, finished);
      expect(await report()).toContain("all built");
    } finally {
      awaitDecision.mockRestore();
      saveExecApprovals(before);
    }
  });

  it("reports the computer's own timeout, which comes just after the limit", async () => {
    const invoke = await approved({ timeoutSec: 40 });
    await vi.advanceTimersByTimeAsync(42 * SECOND);
    await answer(invoke, { ...finished, exitCode: null, timedOut: true, success: false, stdout: "half built" });

    const text = await report();
    expect(text).toContain("half built");
    expect(text).not.toContain("invoke-failed");
  });
});

describe("a command that needs no approval on a paired computer", () => {
  it.each([120, 120.0005])("is waited for past 30 seconds when a limit of %s seconds is named", async (timeoutSec) => {
    const call = watch(run({ timeoutSec }));
    const invoke = await asked();
    await vi.advanceTimersByTimeAsync(40 * SECOND);
    expect(call.state).toEqual({});

    await answer(invoke, finished);
    await call.settled;
    expect(call.state.error).toBeUndefined();
    expect(call.state.value?.content).toEqual([{ type: "text", text: "all built" }]);
  });

  it("says the computer did not answer once the named limit and its margin have passed", async () => {
    const call = watch(run({ timeoutSec: 40 }));
    await asked();
    await vi.advanceTimersByTimeAsync(44 * SECOND);
    expect(call.state).toEqual({});
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    await call.settled;
    expect(call.state.error).toContain("did not answer within 45s");
    expect(call.state.error).not.toContain("gateway timeout");
  });

  it.each([
    ["with no limit named", {}],
    ["in the background, with a limit named", { startRequested: true, timeoutSec: 120 }],
  ])("is waited for 30 seconds %s", async (_name, params) => {
    const call = watch(run(params));
    await asked();
    await vi.advanceTimersByTimeAsync(28 * SECOND);
    expect(call.state).toEqual({});
    await vi.advanceTimersByTimeAsync(4 * SECOND);
    await call.settled;
    expect(call.state.error).toContain("did not answer within 30s");
    expect(call.state.error).not.toContain("gateway timeout");
  });
});

describe("how often a command on a paired computer is reported", () => {
  it.each([
    ["before its answer", true],
    ["after its answer", false],
  ])("once for a command without approval, with the computer's event %s", async (_name, eventFirst) => {
    const call = watch(run({}));
    const invoke = await asked();
    if (eventFirst) {
      await tellFinished(invoke);
    }
    await answer(invoke, finished);
    await call.settled;
    if (!eventFirst) {
      await tellFinished(invoke);
    }

    expect(call.state.value?.content).toEqual([{ type: "text", text: "all built" }]);
    expect(commandNotices()).toEqual([]);
  });

  it("once for an approved command", async () => {
    const invoke = await approved({});
    await tellFinished(invoke);
    await answer(invoke, finished);

    expect(await report()).toContain("all built");
    expect(commandNotices()).toEqual([]);
  });

  it("once for a command the computer refuses to run", async () => {
    const call = watch(run({}));
    const invoke = await asked();
    const { runId, sessionKey } = JSON.parse(invoke.paramsJSON ?? "{}") as Record<string, string>;
    await computer.request("node.event", {
      event: "exec.denied",
      payloadJSON: JSON.stringify({ sessionKey, runId, host: "node", command: "make all", reason: "security=deny" }),
    });
    await computer.request("node.invoke.result", {
      id: invoke.id,
      nodeId: invoke.nodeId,
      ok: false,
      error: { code: "UNAVAILABLE", message: "exec is off on this computer" },
    });
    await call.settled;

    expect(call.state.error).toContain("exec is off on this computer");
    expect(commandNotices()).toEqual([]);
  });

  it("by the computer's event when the command outlives the wait for its answer", async () => {
    const call = watch(run({}));
    const invoke = await asked();
    await vi.advanceTimersByTimeAsync(32 * SECOND);
    await call.settled;
    expect(call.state.error).toContain("did not answer within 30s");
    expect(commandNotices()).toEqual([]);

    await tellFinished(invoke);
    expect(commandNotices()).toEqual([expect.stringContaining("all built")]);
  });

  it("by the computer's event, already here, when the answer itself is lost", async () => {
    const call = watch(run({}));
    const invoke = await asked();
    await tellFinished(invoke);
    expect(commandNotices()).toEqual([]);

    await vi.advanceTimersByTimeAsync(32 * SECOND);
    await call.settled;
    await vi.waitFor(() => expect(commandNotices()).toEqual([expect.stringContaining("all built")]));
  });

  it("by the computer's event when an approved command's answer is lost", async () => {
    const invoke = await approved({ timeoutSec: 40 });
    await tellFinished(invoke);
    expect(commandNotices()).toEqual([]);

    await vi.advanceTimersByTimeAsync(46 * SECOND);
    expect(await report()).toContain("invoke-failed");
    await vi.waitFor(() => expect(commandNotices()).toEqual([expect.stringContaining("all built")]));
  });

  it.each([
    ["in a chat", {}],
    ["in no chat", { sessionKey: undefined }],
  ])("apart from another chat's command with the same run id, for a command %s", async (_name, params) => {
    const call = watch(run(params));
    const invoke = await asked();
    await tellFinished(invoke, { sessionKey: "agent:main:other", output: "the other chat's" });
    expect(commandNotices()).toEqual([expect.stringContaining("the other chat's")]);

    // A computer that was given no chat says "node" in its event.
    await tellFinished(invoke, "sessionKey" in params ? { sessionKey: "node" } : {});
    await answer(invoke, finished);
    await call.settled;
    expect(commandNotices()).toHaveLength(1);
  });

  it("by the computer's event when the turn is stopped while it waits", async () => {
    const stop = new AbortController();
    const call = watch(run({ signal: stop.signal }));
    const invoke = await asked();
    stop.abort(new Error("stopped by the operator"));
    await call.settled;
    expect(call.state.error).toContain("stopped by the operator");

    await tellFinished(invoke);
    await answer(invoke, finished);
    expect(commandNotices()).toEqual([expect.stringContaining("all built")]);
  });

  it("by the computer's event for a run nobody here waits for", async () => {
    await tellFinished({ id: "i", nodeId: "n", command: "system.run", paramsJSON: '{"runId":"run-from-elsewhere"}' });
    expect(commandNotices()).toEqual([expect.stringContaining("run-from-elsewhere")]);
  });
});
