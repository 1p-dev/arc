/**
 * An input that is tried once more when its computer had no free process stream, through the real gateway service: the
 * run's end reaches the queue as `agent.wait` gives it (`toSubagentWaitResult`), a text with a code beside it, never as
 * the error the harness threw.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AcpRuntimeError } from "../../acp/runtime/errors.js";
import { toSubagentWaitResult } from "../../gateway/agent-wait-result.js";
import { NodeProcessStreamError } from "../../infra/node-process-stream-call.js";
import { runErrorCode } from "../../infra/run-error-code.js";
import { SIDEKICK_STREAM_LIMIT } from "../../infra/sidekick-process-stream.js";
import { getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createSessionInputQueueStore } from "./store.js";

vi.mock("../../gateway/session-utils.js", () => ({
  loadSessionEntry: (sessionKey: string) => ({
    cfg: { agents: { list: [{ id: "main", default: true }] } },
    entry: { sessionId: `sid:${sessionKey}` },
    canonicalKey: sessionKey,
    storePath: "missing-sessions.db",
  }),
}));

vi.mock("../steering.js", () => ({
  steerSystemEntryIntoActiveRun: () => false,
  steerIntoActiveRun: () => false,
  withdrawMidTurnSteer: () => "unknown",
}));

vi.mock("../../gateway/system-entry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/system-entry.js")>()),
  appendSystemEntryInSessionLane: async () => ({ ok: true }),
}));

import { createGatewaySessionInputDeliveryService } from "./gateway.js";

type ServiceParams = Parameters<typeof createGatewaySessionInputDeliveryService>[0];

const SESSION = "agent:main:coder";
const FULL = "the computer still has 16 of 16 process streams";

let scratch = "";
let now = Date.UTC(2026, 11, 1, 9, 0, 0);
let stop: (() => void) | undefined;

/** How a failed turn ends for a waiter: what the run's error says, and its code when a waiter acts on it. */
function endOf(error: Error) {
  const errorCode = runErrorCode(error);
  return toSubagentWaitResult({ status: "error", error: error.message, ...(errorCode ? { errorCode } : {}) });
}

async function startService(ends: Array<ReturnType<typeof toSubagentWaitResult>>) {
  const runFromStoredAuthority = vi.fn<ServiceParams["runFromStoredAuthority"]>(async () => ({ runId: "run-1" }));
  const store = createSessionInputQueueStore(getPlayerOneDb());
  const service = createGatewaySessionInputDeliveryService({
    store,
    now: () => now,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    subagent: { waitForRun: async () => ends.shift() ?? { status: "ok" as const } },
    runFromStoredAuthority,
  });
  stop = () => service.stop();
  service.start();
  await service.deliver({
    sessionKey: SESSION,
    idempotencyKey: "resume-1",
    consumeOnClaim: true,
    input: { kind: "system", type: "gateway-restart", text: "Carry on." },
  });
  const settle = async () => {
    await service.drainNow();
    await service.waitForIdle();
  };
  return { runFromStoredAuthority, store, settle };
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "session-input-stream-limit-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
});

afterEach(() => {
  stop?.();
  stop = undefined;
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("an at-most-once input whose computer had no free process stream", () => {
  it("is tried once more after a while, and not a third time", async () => {
    const full = () =>
      endOf(
        new AcpRuntimeError("ACP_TURN_FAILED", FULL, {
          cause: new NodeProcessStreamError(SIDEKICK_STREAM_LIMIT, FULL),
        }),
      );
    const { runFromStoredAuthority, store, settle } = await startService([full(), full()]);
    await settle();
    expect(runFromStoredAuthority).toHaveBeenCalledTimes(1);
    expect(store.countQueued()).toBe(1);

    now += 60_000;
    await settle();
    expect(runFromStoredAuthority).toHaveBeenCalledTimes(2);
    expect(store.countQueued()).toBe(0);
  });

  it("is not tried again for another failure, whatever its words say", async () => {
    const { runFromStoredAuthority, store, settle } = await startService([
      endOf(new AcpRuntimeError("ACP_TURN_FAILED", FULL)),
    ]);
    await settle();
    expect(runFromStoredAuthority).toHaveBeenCalledTimes(1);
    expect(store.countQueued()).toBe(0);
  });
});
