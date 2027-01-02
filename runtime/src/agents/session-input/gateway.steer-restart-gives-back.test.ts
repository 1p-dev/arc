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
import type { PlayerOneConfig } from "../../config/config.js";
import { toSubagentWaitResult } from "../../gateway/agent-wait-result.js";
import { abortChatRunsForSessionKey, type ChatAbortControllerEntry } from "../../gateway/chat-abort.js";
import { registerSessionStopper } from "../../gateway/session-run-stop.js";
import { emitAgentEvent, resetAgentEventsForTest } from "../../infra/agent-events.js";
import { runErrorCode } from "../../infra/run-error-code.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import type { SubagentRunParams } from "../../plugins/runtime/types.js";
import { enqueueCommandInLane, resetAllLanes } from "../../process/command-queue.js";
import { readAbortReason } from "../abort-reason.js";
import { liftHaltFence } from "../halt-fence.js";
import {
  clearRunQueued,
  noteRunQueued,
  readQueuedRun,
  resetQueuedRunsForTest,
} from "../pi-embedded-runner/queued-runs.js";
import { holdQueueForSteerRestart } from "../steer-restart-hold.js";
import { __testing as subagentControlTesting, steerControlledSubagentRun } from "../subagent-control.js";
import { resetSubagentRegistryForTests } from "../subagent-registry.js";
import { createGatewaySessionInputDeliveryService } from "./gateway.js";
import { isTurnGivenBack, TurnGivenBackError } from "./given-back-turn.js";
import { createSessionInputQueueStore } from "./store.js";

const LEAD = "agent:main:subagent:lead";
const WORKER = "agent:main:subagent:worker";
const LANE = `session:${WORKER}`;

const fixture = vi.hoisted(() => ({ dir: "" }));
const loadSessionEntry = vi.hoisted(() => (sessionKey: string) => ({
  cfg: { agents: { list: [{ id: "main", default: true }] } },
  entry: { sessionId: "s-worker", sessionFile: `${fixture.dir}/s-worker.jsonl` },
  canonicalKey: sessionKey,
  storePath: `${fixture.dir}/sessions.json`,
}));
vi.mock("../../gateway/session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/session-utils.js")>()),
  loadSessionEntry,
}));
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
  subagentControlTesting.setDepsForTest();
  resetSubagentRegistryForTests({ persist: false });
  resetQueuedRunsForTest();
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

  it("gives back a waiting message on a real steer restart through the gateway stopper", async () => {
    const storePath = path.join(fixture.dir, "sessions.json");
    fs.writeFileSync(storePath, JSON.stringify({ [WORKER]: { sessionId: "s-worker", updatedAt: 1 } }), "utf-8");
    const cfg = { session: { mainKey: "main", store: storePath } } as PlayerOneConfig;

    const chatAbortControllers = new Map<string, ChatAbortControllerEntry>();
    const chatAbortedRuns = new Map<string, number>();
    const releaseStopper = registerSessionStopper({
      stopRuns: (params) =>
        abortChatRunsForSessionKey(
          {
            chatAbortControllers,
            chatRunBuffers: new Map(),
            chatDeltaSentAt: new Map(),
            chatDeltaLastBroadcastLen: new Map(),
            chatAbortedRuns,
            removeChatRun: () => undefined,
            agentRunSeq: new Map(),
            broadcast: () => {},
            nodeSendToSession: () => {},
          },
          params,
        ).runIds,
      cancelHarnessTurn: () => false,
      quiet: async () => ({ wakes: [], queuedInputs: 0 }),
      recordStop: async () => {},
    });

    const turns = new Map<string, Promise<unknown>>();
    const firstRunIds: string[] = [];
    const store = createSessionInputQueueStore(getPlayerOneDb());
    const service = createGatewaySessionInputDeliveryService({
      store,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      subagent: { waitForRun: async ({ runId }) => toSubagentWaitResult(await turns.get(runId)) },
      runFromStoredAuthority: async (params) => {
        const runId = params.idempotencyKey ?? "run";
        if (params.clientMessageId === "first") {
          firstRunIds.push(runId);
        }
        handedOver.push(params.message);
        const controller = new AbortController();
        chatAbortControllers.set(runId, {
          controller,
          sessionId: "s-worker",
          sessionKey: WORKER,
          startedAtMs: Date.now(),
          expiresAtMs: Number.MAX_SAFE_INTEGER,
          origin: "agent",
        });
        const write = (failure?: unknown) =>
          persistFailedUserTurn({
            sessionFile: path.join(fixture.dir, "s-worker.jsonl"),
            sessionId: "s-worker",
            sessionKey: WORKER,
            sessionAgentId: "main",
            message: params.message,
            ...(params.clientMessageId ? { clientMessageId: params.clientMessageId } : {}),
            idempotencyKey: runId,
            ...(failure ? { failure } : {}),
          });
        const promise = (async () => {
          try {
            await enqueueCommandInLane(
              LANE,
              async () => {
                clearRunQueued(runId);
                ran.push(params.message);
                await write();
              },
              {
                onQueued: (info) =>
                  noteRunQueued({
                    runId,
                    sessionKey: WORKER,
                    sessionId: "s-worker",
                    lane: LANE,
                    info,
                    stopSignal: controller.signal,
                  }),
              },
            );
            return { status: "ok" };
          } catch (failure) {
            const givenBack = isTurnGivenBack({
              failure,
              started: false,
              stopped: controller.signal.aborted,
              sessionKey: WORKER,
              clientMessageId: params.clientMessageId,
            });
            if (!givenBack) {
              await write(failure);
            }
            const error = givenBack ? new TurnGivenBackError(failure) : failure;
            return { status: "error", error: String(error), errorCode: runErrorCode(error) };
          } finally {
            clearRunQueued(runId);
            chatAbortControllers.delete(runId);
          }
        })();
        turns.set(runId, promise);
        return { runId };
      },
    });
    stop = () => service.stop();
    service.start();

    let endRunningTurn = () => {};
    const runningAbort = new AbortController();
    chatAbortControllers.set("run-running", {
      controller: runningAbort,
      sessionId: "s-worker",
      sessionKey: WORKER,
      startedAtMs: Date.now(),
      expiresAtMs: Number.MAX_SAFE_INTEGER,
      origin: "agent",
    });
    const runningTurn = enqueueCommandInLane(
      LANE,
      () =>
        new Promise<void>((resolve) => {
          endRunningTurn = resolve;
          if (runningAbort.signal.aborted) {
            resolve();
          } else {
            runningAbort.signal.addEventListener("abort", () => resolve(), { once: true });
          }
        }),
    );

    let steerTurn: Promise<void> | undefined;
    subagentControlTesting.setDepsForTest({
      callGateway: (async (opts: { method?: string; params?: Record<string, unknown> }) => {
        if (opts.method === "agent.wait") {
          await runningTurn;
          return { status: "ok" };
        }
        if (opts.method === "agent") {
          const steerRunId = typeof opts.params?.idempotencyKey === "string" ? opts.params.idempotencyKey : "run-steer";
          const steerMessage = typeof opts.params?.message === "string" ? opts.params.message : "";
          steerTurn = enqueueCommandInLane(LANE, async () => {
            emitAgentEvent({ runId: steerRunId, stream: "lifecycle", data: { phase: "start" } });
            ran.push(steerMessage);
          });
          return { runId: steerRunId };
        }
        return { status: "ok" };
      }) as never,
    });

    try {
      const first = await service.deliver({
        sessionKey: WORKER,
        idempotencyKey: "first",
        steerMode: "defer",
        input: { kind: "user", text: "first" },
      });
      await service.deliver({
        sessionKey: WORKER,
        idempotencyKey: "second",
        steerMode: "defer",
        input: { kind: "user", text: "second" },
      });
      await vi.waitFor(() => {
        const id = firstRunIds[0];
        expect(id ? readQueuedRun(id) : undefined).toBeDefined();
      });
      const firstRunId = firstRunIds[0];
      if (!firstRunId) {
        throw new Error("expected first run id");
      }

      const steered = await steerControlledSubagentRun({
        cfg,
        controller: {
          controllerSessionKey: LEAD,
          callerSessionKey: LEAD,
          callerIsSubagent: true,
          controlScope: "children",
        },
        entry: {
          runId: "run-running",
          childSessionKey: WORKER,
          requesterSessionKey: LEAD,
          requesterDisplayKey: "lead",
          controllerSessionKey: LEAD,
          task: "work",
          cleanup: "keep",
          createdAt: 1,
          startedAt: 1,
        },
        message: "steer",
      });

      expect(steered).toMatchObject({ status: "accepted", mode: "restart" });
      expect(runningAbort.signal.aborted).toBe(true);
      expect(readAbortReason(runningAbort.signal.reason)).toBe("superseded");
      expect(chatAbortedRuns.has("run-running")).toBe(true);
      expect(chatAbortedRuns.has(firstRunId)).toBe(false);

      if (!steerTurn) {
        throw new Error("expected steer run");
      }
      await steerTurn;
      await vi.waitFor(async () => {
        await service.drainNow();
        expect(ran).toEqual(["steer", "first", "second"]);
      });
      await service.waitForIdle();
      expect(firstRunIds).toEqual([firstRunId, firstRunId]);
      expect(handedOver).toEqual(["first", "first", "second"]);
      expect(store.get(first.deliveryId)).toBeUndefined();
      expect(store.countQueued()).toBe(0);
    } finally {
      endRunningTurn();
      releaseStopper();
    }
  });
});
