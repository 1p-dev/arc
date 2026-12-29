/**
 * A message the queue handed over, whose turn waits in its session's lane when a steer restarts the session: it goes
 * back to the queue and runs after the steer, once, ahead of what was queued after it. Through the real queue in 1p.db,
 * the real lane, the real clearing and the steer's hold; the run stands in for the agent command
 * (`commands/agent.test.ts` drives that).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSessionQueues } from "../../auto-reply/reply/queue/cleanup.js";
import { persistFailedUserTurn } from "../../commands/agent/failed-turn-persistence.js";
import { toSubagentWaitResult } from "../../gateway/agent-wait-result.js";
import { emitAgentEvent, resetAgentEventsForTest } from "../../infra/agent-events.js";
import { runErrorCode } from "../../infra/run-error-code.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import type { SubagentRunParams } from "../../plugins/runtime/types.js";
import { enqueueCommandInLane, resetAllLanes } from "../../process/command-queue.js";
import { liftHaltFence } from "../halt-fence.js";
import { holdQueueForSteerRestart } from "../steer-restart-hold.js";
import { createGatewaySessionInputDeliveryService } from "./gateway.js";
import { isTurnGivenBack, TurnGivenBackError } from "./given-back-turn.js";
import { createSessionInputQueueStore } from "./store.js";

const WORKER = "agent:main:subagent:worker";
const LANE = `session:${WORKER}`;

const fixture = vi.hoisted(() => ({ dir: "" }));
const loadSessionEntry = vi.hoisted(() => (sessionKey: string) => ({
  cfg: { agents: { list: [{ id: "main", default: true }] } },
  entry: { sessionId: "s-worker", sessionFile: `${fixture.dir}/s-worker.jsonl` },
  canonicalKey: sessionKey,
  storePath: `${fixture.dir}/sessions.json`,
}));
vi.mock("../../gateway/session-utils.js", () => ({ loadSessionEntry }));
vi.mock("../../gateway/session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/session-utils.lookup.js")>()),
  loadSessionEntry,
}));
vi.mock("../steering.js", () => ({
  steerIntoActiveRun: () => false,
  steerSystemEntryIntoActiveRun: () => false,
  withdrawMidTurnSteer: () => "unknown",
}));

let ran: string[] = [];
let handedOver: string[] = [];
let stop: (() => void) | undefined;

/** One run: it waits in the session's lane, then answers. A turn cancelled there ends as the agent command ends it. */
async function runTurn(params: SubagentRunParams): Promise<unknown> {
  const write = (failure?: unknown) =>
    persistFailedUserTurn({
      sessionFile: path.join(fixture.dir, "s-worker.jsonl"),
      sessionId: "s-worker",
      sessionKey: WORKER,
      sessionAgentId: "main",
      message: params.message,
      ...(params.clientMessageId ? { clientMessageId: params.clientMessageId } : {}),
      idempotencyKey: params.idempotencyKey ?? "run",
      ...(failure ? { failure } : {}),
    });
  try {
    await enqueueCommandInLane(LANE, async () => {
      ran.push(params.message);
      await write();
    });
    return { status: "ok" };
  } catch (failure) {
    const givenBack = isTurnGivenBack({
      failure,
      started: false,
      stopped: false,
      sessionKey: WORKER,
      clientMessageId: params.clientMessageId,
    });
    if (!givenBack) {
      await write(failure);
    }
    const error = givenBack ? new TurnGivenBackError(failure) : failure;
    return { status: "error", error: String(error), errorCode: runErrorCode(error) };
  }
}

function startService() {
  const turns = new Map<string, Promise<unknown>>();
  const store = createSessionInputQueueStore(getPlayerOneDb());
  const service = createGatewaySessionInputDeliveryService({
    store,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    subagent: { waitForRun: async ({ runId }) => toSubagentWaitResult(await turns.get(runId)) },
    runFromStoredAuthority: async (params) => {
      const runId = params.idempotencyKey ?? "run";
      handedOver.push(params.message);
      turns.set(runId, runTurn(params));
      return { runId };
    },
  });
  stop = () => service.stop();
  service.start();
  const send = (text: string) =>
    service.deliver({ sessionKey: WORKER, idempotencyKey: text, steerMode: "defer", input: { kind: "user", text } });
  return { service, store, send };
}

/** A turn at work in the session's lane, until the returned function ends it. */
function turnAtWork(): () => void {
  let end = () => {};
  void enqueueCommandInLane(LANE, () => new Promise<void>((resolve) => (end = resolve)));
  return () => end();
}

beforeEach(() => {
  fixture.dir = fs.mkdtempSync(path.join(os.tmpdir(), "steer-gives-back-"));
  setPlayerOneDbPathForTests(path.join(fixture.dir, "1p.db"));
  fs.writeFileSync(path.join(fixture.dir, "s-worker.jsonl"), "");
  resetAgentEventsForTest();
  resetAllLanes();
  ran = [];
  handedOver = [];
});

afterEach(() => {
  stop?.();
  stop = undefined;
  liftHaltFence(WORKER);
  resetAllLanes();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(fixture.dir, { recursive: true, force: true });
});

describe("a message whose turn waits in the lane", () => {
  it("runs after the steer that restarts its session, once, with every try in hand", async () => {
    const { service, store, send } = startService();
    const endTurn = turnAtWork();
    const first = await send("first");
    await send("second");
    await vi.waitFor(() => expect(handedOver).toEqual(["first"]));

    // As `steerControlledSubagentRun` does it: hold, cut and clear, then the steer's own run.
    holdQueueForSteerRestart(WORKER, "run-steer");
    clearSessionQueues([WORKER], { forRestart: true });
    endTurn();
    await vi.waitFor(() => expect(store.get(first.deliveryId)?.leaseOwner ?? null).toBeNull());
    expect(store.get(first.deliveryId)).toMatchObject({ attempts: 0 });
    expect(ran).toEqual([]);
    const steer = enqueueCommandInLane(LANE, async () => {
      ran.push("steer");
    });
    emitAgentEvent({ runId: "run-steer", stream: "lifecycle", data: { phase: "start" } });
    await steer;

    await vi.waitFor(async () => {
      await service.drainNow();
      expect(ran).toEqual(["steer", "first", "second"]);
    });
    await service.waitForIdle();
    expect(handedOver).toEqual(["first", "first", "second"]);
    expect(store.countQueued()).toBe(0);
  });

  it("does not run after a stop cleared the lane", async () => {
    const { service, store, send } = startService();
    const endTurn = turnAtWork();
    await send("first");
    await vi.waitFor(() => expect(handedOver).toEqual(["first"]));

    clearSessionQueues([WORKER]);
    endTurn();
    await service.waitForIdle();
    await service.drainNow();
    await service.waitForIdle();

    expect(ran).toEqual([]);
    expect(handedOver).toEqual(["first"]);
    expect(store.countQueued()).toBe(0);
  });
});
