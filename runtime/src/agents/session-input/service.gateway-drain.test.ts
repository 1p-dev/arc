import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { persistFailedUserTurn } from "../../commands/agent/failed-turn-persistence.js";
import { resolveStateDir } from "../../config/paths.js";
import { beginGatewayInstance, markRunActive, recoverInterruptedRuns } from "../../gateway/active-runs.js";
import { appendSystemEntryToTranscript } from "../../gateway/system-entry.js";
import { closePlayerOneDb, getPlayerOneDb } from "../../player-one-db/database.js";
import type { SubagentRunParams } from "../../plugins/runtime/types.js";
import {
  GatewayDrainingError,
  isGatewayDraining,
  markGatewayDraining,
  resetAllLanes,
} from "../../process/command-queue.js";
import { readClientMessageId } from "../../sessions/client-message-id.js";
import { createModelFallbackFailureError } from "../model-fallback-failure.js";
import { createGatewaySessionInputDeliveryService } from "./gateway.js";
import { createSessionInputDeliveryService, SESSION_INPUT_HELD_FOR_RESTART_EVENT } from "./service.js";
import { createSessionInputQueueStore } from "./store.js";

// A teammate's message that reaches a chat while the gateway shuts down is the
// next process's to run. On mai (2026-11-10) the old process dispatched it,
// the drain refused the run, the refusal wrote the message into the transcript,
// and the queue read that as delivered: it sat unanswered after the restart.
//
// The other half of the rule: only a refusal at admission is held. A turn that
// started is settled from the transcript and resumed by the boot sweep, and is
// never run a second time.

const CHAT = "agent:main:dashboard:drain";
const OTHER_CHAT = "agent:main:dashboard:drain-other";

const fixture = vi.hoisted(() => {
  const state = { dir: "" };
  const sessionId = (sessionKey: string) => sessionKey.replaceAll(":", "-");
  return {
    state,
    steer: vi.fn((): boolean => false),
    sessionId,
    loadSessionEntry: (sessionKey: string) => ({
      cfg: { agents: { list: [{ id: "main", default: true }] } },
      entry: { sessionId: sessionId(sessionKey), sessionFile: `${state.dir}/${sessionId(sessionKey)}.jsonl` },
      canonicalKey: sessionKey,
      storePath: `${state.dir}/sessions.json`,
    }),
  };
});

vi.mock("../../gateway/session-utils.js", () => ({ loadSessionEntry: fixture.loadSessionEntry }));

// The system-entry writer, which repairs a teammate message's guidance entry,
// reads the session through the lookup module.
vi.mock("../../gateway/session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/session-utils.lookup.js")>()),
  loadSessionEntry: fixture.loadSessionEntry,
}));

vi.mock("../steering.js", () => ({
  steerIntoActiveRun: () => fixture.steer(),
  steerSystemEntryIntoActiveRun: () => false,
}));

type RunOutcome = "ok" | "refused" | "failed";
type RunTurn = (params: SubagentRunParams) => Promise<RunOutcome>;

const instances: Array<{ stop(): void }> = [];

function transcriptPath(sessionKey: string): string {
  return path.join(fixture.state.dir, `${fixture.sessionId(sessionKey)}.jsonl`);
}

/** A teammate's message as the `teammate` tool queues it: interrupt mode, with its team-chat record. */
function teammateMessage(idempotencyKey: string, sessionKey = CHAT) {
  return {
    sessionKey,
    idempotencyKey,
    steerMode: "interrupt" as const,
    input: {
      kind: "user" as const,
      text: "Verdict written: work/T-bcc8-sheet-check/verdict.md",
      inputProvenance: {
        kind: "inter_session" as const,
        sourceSessionKey: "agent:main:subagent:checker",
        sourceTool: "teammate",
      },
      teamChat: {
        record: {
          threadId: `thread-${idempotencyKey}`,
          fromAgentId: "main",
          fromSessionKey: "agent:main:subagent:checker",
          toAgentId: "main",
          toSessionKey: sessionKey,
          deliveryMode: "wake" as const,
          direction: "incoming" as const,
        },
      },
    },
  };
}

/**
 * What a run writes of its input, through the agent command's own writer. With
 * a `failure` it is that command's catch for a turn that never started;
 * without one it stands for the prompt a turn stores once it is under way.
 */
async function writeTurn(params: SubagentRunParams, failure?: unknown): Promise<void> {
  await persistFailedUserTurn({
    sessionFile: transcriptPath(params.sessionKey),
    sessionId: fixture.sessionId(params.sessionKey),
    sessionKey: params.sessionKey,
    sessionAgentId: "main",
    message: params.message,
    ...(params.clientMessageId ? { clientMessageId: params.clientMessageId } : {}),
    ...(params.teamChat ? { teamChat: params.teamChat } : {}),
    idempotencyKey: params.idempotencyKey ?? "run",
    ...(failure ? { failure } : {}),
  });
}

/** A run the session lane refuses because the gateway drains: nothing of it ran. */
const refusedRun: RunTurn = async (params) => {
  await writeTurn(params, new GatewayDrainingError());
  return "refused";
};

/** A run whose first model rested or failed, and whose second one the draining gateway refused: the walk's own failure. */
function walkRefusedAtItsSecondModel(nothingRan: boolean): RunTurn {
  return async (params) => {
    beginShutdown();
    await writeTurn(
      params,
      createModelFallbackFailureError({
        message: "All models failed (2)",
        attempts: [
          {
            provider: "anthropic",
            model: "claude-opus-5",
            error: "Provider anthropic is in cooldown",
            reason: "rate_limit",
            ...(nothingRan ? {} : { dispatched: true as const }),
          },
          {
            provider: "openai",
            model: "gpt-test",
            error: new GatewayDrainingError().message,
            reason: "gateway_restarting",
            drainCause: "stop",
            nothingRan,
          },
        ],
      }),
    );
    return "refused";
  };
}

/** A run that takes its input and answers. */
const answeredRun: RunTurn = async (params) => {
  await writeTurn(params);
  return "ok";
};

/**
 * A turn on an ACP session or a CLI-backed model: it ran, its prompt is
 * written only when it ends, and it ends in a failure after the drain began.
 */
const startedThenFailedRun: RunTurn = async (params) => {
  beginShutdown();
  await writeTurn(params);
  return "failed";
};

/** An embedded run under way: its marker from lifecycle start, and its prompt in the transcript. */
async function startEmbeddedRun(params: SubagentRunParams): Promise<void> {
  markRunActive({ sessionKey: params.sessionKey, runId: params.idempotencyKey ?? "run" });
  await writeTurn(params);
}

/** One gateway process: the boot sweep, then the real binding over the real queue in 1p.db. */
async function startProcess(runTurn: RunTurn) {
  const runs: string[] = [];
  const outcomes = new Map<string, RunOutcome>();
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  const service = createGatewaySessionInputDeliveryService({
    store: createSessionInputQueueStore(getPlayerOneDb()),
    logger,
    subagent: {
      waitForRun: vi.fn(async ({ runId }: { runId: string }) => {
        const outcome = outcomes.get(runId);
        if (outcome === "ok") {
          return { status: "ok" as const };
        }
        return {
          status: "error" as const,
          error: outcome === "refused" ? new GatewayDrainingError().message : "the turn failed",
        };
      }),
    },
    runFromStoredAuthority: vi.fn(async (params: SubagentRunParams) => {
      const runId = params.idempotencyKey ?? "run";
      runs.push(params.clientMessageId ?? "");
      outcomes.set(runId, await runTurn(params));
      return { runId };
    }),
  });
  instances.push(service);
  // As the gateway boots: continuations for the turns the last process left
  // cut short are queued before the queue starts.
  await recoverInterruptedRuns({
    deliver: (params) => service.deliver(params),
    deliverWithRunAuthority: (params, runAuthority) => service.deliverWithRunAuthority(params, runAuthority),
  });
  service.start();
  return {
    service,
    runs,
    logger,
    async settle() {
      await service.drainNow();
      await service.waitForIdle();
    },
  };
}

/** SIGTERM: the run loop marks the runtime draining before anything else. */
function beginShutdown(): void {
  markGatewayDraining("stop");
}

/** The old process stops; the next starts as a new instance with the drain flag clear. */
function nextProcess(): void {
  for (const instance of instances.splice(0)) {
    instance.stop();
  }
  resetAllLanes();
  beginGatewayInstance();
}

function queueEntry(idempotencyKey: string, sessionKey = CHAT) {
  const store = createSessionInputQueueStore(getPlayerOneDb());
  const status = store.deliveryStatus({ sessionKey, idempotencyKey });
  return {
    status: status.status,
    row: status.status === "missing" ? undefined : store.get(status.deliveryId),
  };
}

/** The one line each held input gets, with its ids. */
function heldLines(logger: { info: ReturnType<typeof vi.fn> }): string[] {
  return logger.info.mock.calls
    .map(([line]) => String(line))
    .filter((line) => line.includes(`evt=${SESSION_INPUT_HELD_FOR_RESTART_EVENT} `) && line.includes(CHAT));
}

type TranscriptRow = { type?: string; message?: { role?: string; idempotencyKey?: string } };

function transcriptRows(sessionKey: string): TranscriptRow[] {
  return fs
    .readFileSync(transcriptPath(sessionKey), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TranscriptRow)
    .filter((entry) => entry.type === "message" && entry.message?.role === "user");
}

/** The queue keys of the inputs written to a chat's transcript, in order. */
function writtenInputs(sessionKey = CHAT): string[] {
  return transcriptRows(sessionKey).flatMap((entry) => readClientMessageId(entry.message) ?? []);
}

/** How many times the team-chat guidance entry that goes with an input was written. */
function guidanceEntries(idempotencyKey: string, sessionKey = CHAT): number {
  return transcriptRows(sessionKey).filter(
    (entry) => entry.message?.idempotencyKey === `${idempotencyKey}:team-chat-guidance`,
  ).length;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  fixture.state.dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-input-drain-"));
  for (const sessionKey of [CHAT, OTHER_CHAT]) {
    fs.writeFileSync(transcriptPath(sessionKey), "", "utf8");
  }
  fixture.steer.mockReset();
  fixture.steer.mockReturnValue(false);
  beginGatewayInstance();
});

afterEach(() => {
  for (const instance of instances.splice(0)) {
    instance.stop();
  }
  resetAllLanes();
  closePlayerOneDb();
  fs.rmSync(path.join(resolveStateDir(), "active-runs.json"), { force: true });
  fs.rmSync(fixture.state.dir, { recursive: true, force: true });
});

describe("a gateway drain holds session input for the next process", () => {
  it("a teammate message delivered while the gateway drains is run by the next process", async () => {
    const oldProcess = await startProcess(refusedRun);
    beginShutdown();

    const request = teammateMessage("teammate-during-drain");
    expect(await oldProcess.service.deliver(request)).toMatchObject({ status: "queued" });
    await oldProcess.settle();

    expect(oldProcess.runs).toEqual([]);
    expect(queueEntry(request.idempotencyKey)).toMatchObject({ status: "queued", row: { attempts: 0 } });
    expect(heldLines(oldProcess.logger)).toEqual([expect.stringContaining("reason=arrived-during-drain")]);

    nextProcess();
    const newProcess = await startProcess(answeredRun);
    await newProcess.settle();

    expect(newProcess.runs).toEqual([request.idempotencyKey]);
    expect(queueEntry(request.idempotencyKey).status).toBe("processed");
    expect(writtenInputs()).toEqual([request.idempotencyKey]);
  });

  it.each([
    {
      where: "before its turn is dispatched",
      // The second steer attempt is the queued turn's own, after the claim.
      steer: () => {
        if (fixture.steer.mock.calls.length > 1) {
          beginShutdown();
        }
        return false;
      },
      run: answeredRun,
      dispatched: 0,
      reason: "before-dispatch",
    },
    {
      where: "by refusing its turn",
      steer: () => false,
      run: async (params: SubagentRunParams) => {
        beginShutdown();
        return await refusedRun(params);
      },
      dispatched: 1,
      reason: "turn-failed-during-drain",
    },
  ])("a teammate message the drain stops $where goes back on the queue without spending a retry", async (drain) => {
    fixture.steer.mockImplementation(drain.steer);
    const oldProcess = await startProcess(drain.run);

    const request = teammateMessage("teammate-claimed-before-drain");
    await oldProcess.service.deliver(request);
    await oldProcess.settle();

    expect(isGatewayDraining()).toBe(true);
    expect(oldProcess.runs).toHaveLength(drain.dispatched);
    expect(queueEntry(request.idempotencyKey)).toMatchObject({ status: "queued", row: { attempts: 0 } });
    expect(queueEntry(request.idempotencyKey).row?.lastError).toBeUndefined();
    // Not written by the refusal, and so not read as delivered.
    expect(writtenInputs()).toEqual([]);
    expect(heldLines(oldProcess.logger)).toEqual([expect.stringContaining(`reason=${drain.reason}`)]);

    nextProcess();
    fixture.steer.mockReset();
    fixture.steer.mockReturnValue(false);
    const newProcess = await startProcess(answeredRun);
    await newProcess.settle();

    expect(newProcess.runs).toEqual([request.idempotencyKey]);
    expect(queueEntry(request.idempotencyKey).status).toBe("processed");
    // Once, from the run the next process started.
    expect(writtenInputs()).toEqual([request.idempotencyKey]);
  });

  // Until 24 Dec 2026 the resting model's reason hid the refusal: the message was written, and nobody answered it.
  it("a message whose first model rested and whose next one the drain refused is run once by the next process", async () => {
    const oldProcess = await startProcess(walkRefusedAtItsSecondModel(true));

    const request = teammateMessage("teammate-first-model-rested");
    await oldProcess.service.deliver(request);
    await oldProcess.settle();

    expect(oldProcess.runs).toEqual([request.idempotencyKey]);
    expect(writtenInputs()).toEqual([]);
    expect(queueEntry(request.idempotencyKey)).toMatchObject({ status: "queued", row: { attempts: 0 } });

    nextProcess();
    const newProcess = await startProcess(answeredRun);
    await newProcess.settle();

    expect(newProcess.runs).toEqual([request.idempotencyKey]);
    expect(queueEntry(request.idempotencyKey).status).toBe("processed");
    expect(writtenInputs()).toEqual([request.idempotencyKey]);
  });

  it("a message the drain refuses on its last attempt is held, not dropped", async () => {
    const oldProcess = await startProcess(async (params) => {
      beginShutdown();
      return await refusedRun(params);
    });

    const request = teammateMessage("teammate-last-attempt");
    const delivered = oldProcess.service.deliver(request);
    // Two ordinary failures came before: one attempt is left.
    getPlayerOneDb()
      .prepare("UPDATE session_input_queue SET attempts = 2 WHERE idempotency_key = ?")
      .run(request.idempotencyKey);
    await delivered;
    await oldProcess.settle();

    expect(oldProcess.runs).toHaveLength(1);
    expect(queueEntry(request.idempotencyKey)).toMatchObject({ status: "queued", row: { attempts: 2 } });

    nextProcess();
    const newProcess = await startProcess(answeredRun);
    await newProcess.settle();

    expect(newProcess.runs).toEqual([request.idempotencyKey]);
    expect(queueEntry(request.idempotencyKey).status).toBe("processed");
  });

  it("a row still leased when the process exits is run once its lease runs out, with every retry in hand", async () => {
    let clock = 1_000;
    const store = createSessionInputQueueStore(getPlayerOneDb());
    const startService = (runTurn: Parameters<typeof createSessionInputDeliveryService>[0]["runTurn"]) => {
      const service = createSessionInputDeliveryService({
        store,
        isGatewayDraining,
        hasPersisted: () => false,
        trySteer: () => false,
        runTurn,
        appendFailureNotice: vi.fn(async () => {}),
        logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
        now: () => clock,
        leaseMs: 1_000,
        pollMs: 60_000,
      });
      instances.push(service);
      service.start();
      return service;
    };
    const turnUnderWay = deferred();
    const exiting = startService(async (_item, signal) => {
      beginShutdown();
      turnUnderWay.resolve();
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("the process exited")), { once: true });
      });
    });

    const request = {
      sessionKey: CHAT,
      idempotencyKey: "leased-at-exit",
      input: { kind: "user" as const, text: "Hi" },
    };
    exiting.deliver(request);
    await exiting.drainNow();
    await turnUnderWay.promise;
    // The shutdown timed out and the process exited: nothing more is written.
    exiting.stop();
    await exiting.waitForIdle();

    expect(store.deliveryStatus(request, { now: clock })).toMatchObject({ status: "processing", attempts: 0 });

    resetAllLanes();
    const ran: string[] = [];
    const next = startService(async (item) => {
      ran.push(item.idempotencyKey);
    });
    clock += 1_001;
    await next.drainNow();
    await next.waitForIdle();

    expect(ran).toEqual([request.idempotencyKey]);
    expect(store.deliveryStatus(request, { now: clock }).status).toBe("processed");
  });
});

describe("a turn that started is never run a second time", () => {
  it("a turn that ran and then failed while the gateway drained is written, and the next process does not run it again", async () => {
    const oldProcess = await startProcess(startedThenFailedRun);

    const request = teammateMessage("teammate-started-then-failed");
    await oldProcess.service.deliver(request);
    await oldProcess.settle();

    expect(oldProcess.runs).toEqual([request.idempotencyKey]);
    expect(writtenInputs()).toEqual([request.idempotencyKey]);

    nextProcess();
    const newProcess = await startProcess(answeredRun);
    await newProcess.settle();

    expect(newProcess.runs).toEqual([]);
    expect(queueEntry(request.idempotencyKey).status).toBe("processed");
    expect(writtenInputs()).toEqual([request.idempotencyKey]);
    // The drain refused the guidance entry that goes with a teammate's message;
    // the next process adds it when it finds the message in the transcript.
    expect(guidanceEntries(request.idempotencyKey)).toBe(1);
  });

  it("a turn whose first model was started before the drain refused the next is written, and not run again", async () => {
    const oldProcess = await startProcess(walkRefusedAtItsSecondModel(false));

    const request = teammateMessage("teammate-first-model-started");
    await oldProcess.service.deliver(request);
    await oldProcess.settle();

    expect(writtenInputs()).toEqual([request.idempotencyKey]);

    nextProcess();
    const newProcess = await startProcess(answeredRun);
    await newProcess.settle();

    expect(newProcess.runs).toEqual([]);
    expect(queueEntry(request.idempotencyKey).status).toBe("processed");
  });

  // The failed-turn writers leave an entry of Arc's own alone. The run writes it under its own key before it asks the
  // model (`pi-embedded-runner/run/input-system-entry.ts`), and that row is what keeps it from being run again.
  it("an entry of Arc's own whose first model was started is not run again either", async () => {
    const oldProcess = await startProcess(async (params) => {
      beginShutdown();
      const entry = params.inputSystemEntry;
      if (!entry) {
        throw new Error("the turn carries no entry");
      }
      appendSystemEntryToTranscript({
        transcriptPath: transcriptPath(params.sessionKey),
        type: entry.type,
        text: entry.text,
        idempotencyKey: entry.idempotencyKey,
      });
      return "refused";
    });

    const request = {
      sessionKey: CHAT,
      idempotencyKey: "own-entry-first-model-started",
      input: { kind: "system" as const, type: "system-notice" as const, text: "The build finished." },
    };
    await oldProcess.service.deliver(request);
    await oldProcess.settle();
    expect(oldProcess.runs).toEqual([request.idempotencyKey]);

    nextProcess();
    const newProcess = await startProcess(answeredRun);
    await newProcess.settle();

    expect(newProcess.runs).toEqual([]);
    expect(queueEntry(request.idempotencyKey).status).toBe("processed");
  });

  it("in one drain, a run refused at admission is run once by the queue and a run cut short mid-turn once by the boot sweep", async () => {
    const refused = teammateMessage("refused-at-admission");
    const cutShort = teammateMessage("cut-short-mid-turn", OTHER_CHAT);
    const refusalOnItsWay = deferred();
    const draining = deferred();
    const oldProcess = await startProcess(async (params) => {
      if (params.sessionKey === OTHER_CHAT) {
        await startEmbeddedRun(params);
        await refusalOnItsWay.promise;
        beginShutdown();
        draining.resolve();
        // The drain's wait ran out and the run was aborted.
        return "failed";
      }
      refusalOnItsWay.resolve();
      await draining.promise;
      return await refusedRun(params);
    });

    await oldProcess.service.deliver(refused);
    await oldProcess.service.deliver(cutShort);
    await oldProcess.settle();

    expect(oldProcess.runs).toHaveLength(2);
    expect(oldProcess.runs).toEqual(expect.arrayContaining([refused.idempotencyKey, cutShort.idempotencyKey]));
    expect(writtenInputs(CHAT)).toEqual([]);
    expect(writtenInputs(OTHER_CHAT)).toEqual([cutShort.idempotencyKey]);

    nextProcess();
    const newProcess = await startProcess(answeredRun);
    await newProcess.settle();

    // The refused input by the queue, the interrupted turn by its continuation,
    // and the interrupted turn's own input not again.
    expect(newProcess.runs).toHaveLength(2);
    expect(newProcess.runs).toEqual(
      expect.arrayContaining([refused.idempotencyKey, expect.stringContaining(":gateway-restart:")]),
    );
    expect(newProcess.runs).not.toContain(cutShort.idempotencyKey);
    expect(queueEntry(refused.idempotencyKey).status).toBe("processed");
    expect(queueEntry(cutShort.idempotencyKey, OTHER_CHAT).status).toBe("processed");
    expect(writtenInputs(CHAT)).toEqual([refused.idempotencyKey]);
    expect(writtenInputs(OTHER_CHAT)).toEqual([cutShort.idempotencyKey, expect.stringContaining(":gateway-restart:")]);
  });

  it("a message held for a chat whose turn the drain cut short runs after that chat's restart continuation", async () => {
    const cutShort = teammateMessage("turn-cut-short");
    const held = teammateMessage("held-behind-the-continuation");
    let deliverHeld: () => Promise<unknown> = async () => undefined;
    const oldProcess = await startProcess(async (params) => {
      await startEmbeddedRun(params);
      beginShutdown();
      // It arrives during the drain's wait for this run, which then runs out.
      await deliverHeld();
      return "failed";
    });
    deliverHeld = async () => await oldProcess.service.deliver(held);

    await oldProcess.service.deliver(cutShort);
    await oldProcess.settle();

    expect(oldProcess.runs).toEqual([cutShort.idempotencyKey]);
    expect(queueEntry(held.idempotencyKey)).toMatchObject({ status: "queued", row: { attempts: 0 } });

    nextProcess();
    const newProcess = await startProcess(answeredRun);
    await newProcess.settle();

    expect(newProcess.runs).toEqual([expect.stringContaining(":gateway-restart:"), held.idempotencyKey]);
    expect(queueEntry(cutShort.idempotencyKey).status).toBe("processed");
    expect(queueEntry(held.idempotencyKey).status).toBe("processed");
    expect(writtenInputs()).toEqual([
      cutShort.idempotencyKey,
      expect.stringContaining(":gateway-restart:"),
      held.idempotencyKey,
    ]);
  });

  it("settles an interrupted turn's row from the transcript once its old lease expires even while the restart continuation stays busy", async () => {
    const cutShort = teammateMessage("mid-turn-stop");
    let clock = Date.now();
    const oldTurnStarted = deferred();
    const oldTurnNeverEnds = deferred();

    const oldService = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(getPlayerOneDb()),
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      now: () => clock,
      subagent: {
        waitForRun: vi.fn(async () => {
          await oldTurnNeverEnds.promise;
          return { status: "ok" as const };
        }),
      },
      runFromStoredAuthority: vi.fn(async (params: SubagentRunParams) => {
        await startEmbeddedRun(params);
        oldTurnStarted.resolve();
        return { runId: params.idempotencyKey ?? "run" };
      }),
    });
    instances.push(oldService);
    oldService.start();
    await oldService.deliver(cutShort);
    await oldTurnStarted.promise;

    // Gateway stops while waitForRun is still in flight: row remains leased with attempts=0.
    nextProcess();
    expect(queueEntry(cutShort.idempotencyKey)).toMatchObject({
      status: "processing",
      row: { attempts: 0 },
    });

    const continuationStarted = deferred();
    const continuationFinish = deferred();
    const newRuns: string[] = [];
    const newService = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(getPlayerOneDb()),
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      now: () => clock,
      subagent: {
        waitForRun: vi.fn(async () => {
          await continuationFinish.promise;
          return { status: "ok" as const };
        }),
      },
      runFromStoredAuthority: vi.fn(async (params: SubagentRunParams) => {
        newRuns.push(params.clientMessageId ?? "");
        await startEmbeddedRun(params);
        continuationStarted.resolve();
        return { runId: params.idempotencyKey ?? "run" };
      }),
    });
    instances.push(newService);
    await recoverInterruptedRuns({
      deliver: (params) => newService.deliver(params),
      deliverWithRunAuthority: (params, runAuthority) => newService.deliverWithRunAuthority(params, runAuthority),
    });
    newService.start();
    await newService.drainNow();
    await continuationStarted.promise;

    // Advance past the 30 s lease while the restart continuation is still running.
    clock += 31_000;
    await newService.drainNow();
    await vi.waitFor(() => {
      expect(newService.deliveryStatus({ sessionKey: CHAT, idempotencyKey: cutShort.idempotencyKey }).status).toBe(
        "processed",
      );
    });
    expect(createSessionInputQueueStore(getPlayerOneDb()).countQueued(CHAT)).toBe(0);
    expect(newRuns).toEqual([expect.stringContaining(":gateway-restart:")]);

    continuationFinish.resolve();
    await newService.waitForIdle();
    expect(writtenInputs()).toEqual([cutShort.idempotencyKey, expect.stringContaining(":gateway-restart:")]);
  });
});

describe("an ordinary failure is not a drain", () => {
  it("an ordinary failure while the gateway is up still spends its retries and is dead-lettered", async () => {
    const db = getPlayerOneDb();
    let clock = 1_000;
    const runTurn = vi.fn(async () => {
      throw new Error("provider adapter failure");
    });
    const appendFailureNotice = vi.fn(async () => {});
    const service = createSessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      isGatewayDraining,
      hasPersisted: () => false,
      trySteer: () => false,
      runTurn,
      appendFailureNotice,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      now: () => clock,
      leaseMs: 1_000,
      pollMs: 60_000,
      retryDelayMs: () => 1,
    });
    instances.push(service);
    service.start();

    const request = {
      sessionKey: CHAT,
      idempotencyKey: "ordinary-failure",
      input: { kind: "user" as const, text: "Hi" },
    };
    service.deliver(request);
    await service.drainNow();
    await service.waitForIdle();
    expect(queueEntry(request.idempotencyKey)).toMatchObject({ status: "queued", row: { attempts: 1 } });

    for (let attempt = 1; attempt < 3; attempt += 1) {
      clock += 2;
      await service.drainNow();
      await service.waitForIdle();
    }

    expect(runTurn).toHaveBeenCalledTimes(3);
    expect(appendFailureNotice).toHaveBeenCalledOnce();
    expect(queueEntry(request.idempotencyKey).status).toBe("dropped");
  });
});
