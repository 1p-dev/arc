import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  recordOperatorAnswerRunStart,
  resetOperatorAnswerRunGateForTests,
} from "../../channels/operator/operator-answer-run-gate.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { TURN_GIVEN_BACK } from "../../infra/run-error-code.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { clearCommandLane, enqueueCommandInLane, isLaneClearedForRestart } from "../../process/command-queue.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { fenceSessionForHalt, fencedSessions, liftHaltFence, onHaltFenceLifted } from "../halt-fence.js";
import { resolveSessionLane } from "../pi-embedded-runner/lanes.js";
import { signalEmbeddedRunSteerabilityChange } from "../pi-embedded-runner/run-steerability-signal.js";
import {
  __testing,
  beginPendingSessionTurn,
  clearActiveEmbeddedRun,
  type EmbeddedPiQueueHandle,
  setActiveEmbeddedRun,
} from "../pi-embedded-runner/runs.js";
import { holdQueueForSteerRestart } from "../steer-restart-hold.js";
import { ARMED_STEER_MAX_WAIT_MS, __testingArmedSteers, cancelArmedSteer } from "../steering-armed.js";
import { __testingPendingSteers, notifyMidTurnSteerDrained } from "../steering-pending.js";
import { steerIntoActiveRun } from "../steering.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";
import { SessionInputTurnFailedError } from "./outage-retry.js";
import { createSessionInputDeliveryService } from "./service.js";
import { createSessionInputQueueStore } from "./store.js";
import { type QueuedSessionInput, SessionInputRefusedError } from "./types.js";

/**
 * What the operator writes joins the reply as soon as it can, and goes before what others have waiting. The store, the
 * steering handler, the armed registry, the run registry and the session lane are the real ones; a turn is the double.
 */

const SESSION_KEY = "agent:main:webchat:operator-first";
const SESSION_ID = "session-operator-first";
const OPERATOR: InputProvenance = { kind: "external_user", sourceChannel: "webchat", origin: "operator" };

/** `takes`: whether the turn can take a message now, which it cannot during a compaction. `read`: the ones it took. */
type Turn = { key: string; takes: boolean; read: string[]; end: () => void };

function textOf(message: { content?: unknown }): string {
  return typeof message.content === "string" ? message.content : JSON.stringify(message.content);
}

/** `picture`: the message that has one, which no running turn can take. */
function createChat(
  options: { failTurnOf?: string; picture?: string; lockTurnKey?: string; ownerOperatorTurns?: boolean } = {},
) {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  migratePlayerOneDb(db);
  const store = createSessionInputQueueStore(db);
  const turns: Turn[] = [];
  const written: string[] = [];
  const handedOver: string[] = [];
  let turnsTake = true;
  let failTurnOf = options.failTurnOf;

  /** Hold the session's lane with a run until its `end`. */
  const run = async (key: string, operator = false): Promise<void> => {
    const work = async () => {
      const turn: Turn = { key, takes: turnsTake, read: [], end: () => {} };
      const take = <T extends { content?: unknown }>(message: T): T => {
        const text = textOf(message);
        turn.read.push(written.find((candidate) => text.includes(candidate)) ?? text);
        setTimeout(() => notifyMidTurnSteerDrained(message), 0);
        return message;
      };
      const isLockTurn = options.lockTurnKey === key;
      const isOwnerOp = options.ownerOperatorTurns === true && operator;
      let releaseOrigin: (() => void) | undefined;
      if (isLockTurn) {
        recordOperatorAnswerRunStart(key, {
          inputSystemEntry: { type: "lock", data: { source: "lock", event: "granted" } },
        });
        releaseOrigin = holdRunTurnOrigin(key, { origin: "operator", passedOn: false }, SESSION_KEY);
      } else if (isOwnerOp) {
        releaseOrigin = holdRunTurnOrigin(key, { origin: "operator", passedOn: false }, SESSION_KEY);
      }
      const handle = {
        queueMessage: async () => {},
        steerCustom: (message: { content?: unknown }) => take({ ...message }),
        steerMessage: take,
        isStreaming: () => turn.takes,
        isCompacting: () => false,
        abort: () => {},
        ...(isLockTurn ? { runId: key, ownerTurn: true, ownerBySessionStamp: true } : {}),
        ...(isOwnerOp ? { runId: key, ownerTurn: true } : {}),
      } as unknown as EmbeddedPiQueueHandle;
      setActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY, "main");
      await new Promise<void>((resolve) => {
        turn.end = resolve;
        turns.push(turn);
        // A run can take messages a moment before its start is told (`pi-embedded-subscribe.handlers.ts`).
        setTimeout(() => emitAgentEvent({ runId: key, stream: "lifecycle", data: { phase: "start" } }), 20);
      });
      clearActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);
      releaseOrigin?.();
    };
    await enqueueCommandInLane(resolveSessionLane(SESSION_KEY), work, { operator });
  };

  const newService = () =>
    createSessionInputDeliveryService({
      store,
      hasPersisted: () => false,
      preHalt: { heldSessions: () => fencedSessions(), shouldDrop: () => false },
      trySteer: (item, callbacks) => {
        const input = item.payload.input;
        if (input.kind !== "user" || item.idempotencyKey === options.picture) {
          return false;
        }
        const provenance = input.inputProvenance ?? item.payload.steerProvenance;
        return steerIntoActiveRun(SESSION_ID, input.text, {
          source: provenance?.kind === "inter_session" ? "inter_session" : "user",
          sessionKey: item.sessionKey,
          steerId: item.deliveryId,
          clientMessageId: item.idempotencyKey,
          displayText: input.text,
          ...(provenance ? { inputProvenance: provenance } : {}),
          ...(callbacks.onQueued ? { onQueued: callbacks.onQueued } : {}),
          ...(callbacks.onRefused ? { onRejected: callbacks.onRefused } : {}),
          onDrained: callbacks.onDrained,
          onLost: callbacks.onLost,
          ...(callbacks.onArmed
            ? {
                nextRun: {
                  sessionKey: item.sessionKey,
                  onArmed: callbacks.onArmed,
                  ...(callbacks.onExpired ? { onExpired: callbacks.onExpired } : {}),
                },
              }
            : {}),
        });
      },
      releaseArmedSteer: (item: QueuedSessionInput) => void cancelArmedSteer(item.deliveryId),
      runTurn: async (item, _signal, onDispatchStart) => {
        const release = beginPendingSessionTurn(item.sessionKey);
        onDispatchStart();
        try {
          if (item.idempotencyKey === failTurnOf) {
            throw new SessionInputRefusedError("the file is too large");
          }
          handedOver.push(item.idempotencyKey);
          await run(item.idempotencyKey, item.composerItem === true);
        } catch (error) {
          // As the agent command and the gateway report it (`given-back-turn.ts`).
          throw isLaneClearedForRestart(error)
            ? new SessionInputTurnFailedError(String(error), undefined, undefined, TURN_GIVEN_BACK)
            : error;
        } finally {
          release();
        }
      },
      applyComposerSessionSettings: async () => ({ failed: "that model is gone" }),
      appendFailureNotice: async () => {},
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      pollMs: 1_000,
    });
  let service = newService();

  return {
    db,
    store,
    turns,
    /** What the queue has started a turn on, also one that waits in the lane. */
    handedOver,
    /** A turn the queue did not start. */
    startsElsewhere: (key: string) => void run(key),
    /** Whether turns that start from now on can take a message. */
    setTurnsTake: (takes: boolean) => {
      turnsTake = takes;
    },
    get service() {
      return service;
    },
    /** The next gateway process, on the same database. */
    restart: () => {
      service.stop();
      service = newService();
      service.start();
    },
    repair: () => {
      failTurnOf = undefined;
    },
    operatorWrites: (key: string, steerMode: "interrupt" | "defer" = "interrupt") => {
      written.push(key);
      return service.enqueueComposerMessage({
        delivery: { sessionKey: SESSION_KEY, idempotencyKey: key, input: { kind: "user", text: key }, steerMode },
        displayText: key,
        steerMode,
        steerProvenance: OPERATOR,
        operatorConnection: true,
        composerAuthor: { ownerAuthority: true },
      });
    },
    agentWrites: (key: string, steerMode: "interrupt" | "defer" = "defer") => {
      written.push(key);
      return service.deliver({
        sessionKey: SESSION_KEY,
        idempotencyKey: key,
        input: {
          kind: "user",
          text: key,
          inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:lead:main", origin: "operator" },
        },
        steerMode,
      });
    },
    /** What a Stop does to the queue (`settleComposerQueueOnStop`). */
    stopReply: () => {
      service.pauseComposerQueue({
        sessionKey: SESSION_KEY,
        pauseReason: "user",
        revertUnread: true,
        unannounced: true,
      });
      service.resumeComposerQueue({ sessionKey: SESSION_KEY, keepFailed: true });
      turns.at(-1)?.end();
    },
    /** A `subagents` steer that restarts the session, in the steps of `steerControlledSubagentRun`. */
    steerRestarts: () => {
      holdQueueForSteerRestart(SESSION_KEY, "steer");
      clearCommandLane(resolveSessionLane(SESSION_KEY), { forRestart: true });
      void run("steer");
      turns.at(-1)?.end();
    },
    snapshot: () => service.getComposerQueueSnapshot(SESSION_KEY),
  };
}

let chat: ReturnType<typeof createChat>;
const settle = (ms = 2_500) => vi.advanceTimersByTimeAsync(ms);

function open(options: Parameters<typeof createChat>[0] = {}) {
  chat = createChat(options);
  chat.service.start();
  return chat;
}

let stopListening = () => {};

beforeEach(() => {
  vi.useFakeTimers();
  stopListening = onHaltFenceLifted(() => void chat.service.drainNow());
});

afterEach(async () => {
  stopListening();
  liftHaltFence(SESSION_KEY);
  chat.service.stop();
  for (const turn of chat.turns) {
    turn.end();
  }
  await settle();
  chat.db.close();
  __testingArmedSteers.reset();
  __testingPendingSteers.reset();
  __testing.resetActiveEmbeddedRuns();
  resetOperatorAnswerRunGateForTests();
  resetRunTurnOriginsForTest();
  vi.useRealTimers();
});

describe("what the operator writes while a reply runs", () => {
  it("joins that reply after a compaction of more than two minutes, with what they wrote after it", async () => {
    open();
    chat.setTurnsTake(false);
    chat.agentWrites("turn-one");
    await settle();

    chat.operatorWrites("written-first");
    await settle(ARMED_STEER_MAX_WAIT_MS + 15_000);
    chat.agentWrites("from-an-agent");
    chat.operatorWrites("written-second");
    await settle(ARMED_STEER_MAX_WAIT_MS);
    expect(chat.turns.map((turn) => turn.key)).toEqual(["turn-one"]);
    expect(chat.turns[0]?.read).toEqual([]);

    chat.turns[0].takes = true;
    signalEmbeddedRunSteerabilityChange(SESSION_ID);
    await settle();
    expect(chat.turns[0]?.read).toEqual(["written-first", "written-second"]);
    expect(chat.snapshot().items).toEqual([]);

    chat.turns[0]?.end();
    await settle();
    expect(chat.turns.map((turn) => turn.key)).toEqual(["turn-one", "from-an-agent"]);
  });

  it("joins the reply to their own message, which found no reply to join when it was sent", async () => {
    open();
    chat.operatorWrites("written-before");
    await settle();
    chat.stopReply();
    await settle();

    chat.operatorWrites("written-a");
    await settle();
    chat.operatorWrites("written-b");
    await settle();

    expect(chat.turns.map((turn) => turn.key)).toEqual(["written-before", "written-a"]);
    expect(chat.turns[1]?.read).toEqual(["written-b"]);
  });
});

describe("a teammate's message during a compaction longer than two minutes", () => {
  it("keeps its place and order past ARMED_STEER_MAX_WAIT_MS and joins when streaming resumes", async () => {
    open();
    chat.setTurnsTake(false);
    chat.agentWrites("turn-one");
    await settle();

    chat.agentWrites("teammate-first", "interrupt");
    await settle(ARMED_STEER_MAX_WAIT_MS + 15_000);
    chat.agentWrites("teammate-second", "interrupt");
    await settle(ARMED_STEER_MAX_WAIT_MS);
    expect(chat.turns.map((turn) => turn.key)).toEqual(["turn-one"]);
    expect(chat.turns[0]?.read).toEqual([]);

    chat.turns[0].takes = true;
    signalEmbeddedRunSteerabilityChange(SESSION_ID);
    await settle();
    chat.agentWrites("teammate-third", "interrupt");
    await settle();
    expect(chat.turns[0]?.read).toEqual(["teammate-first", "teammate-second", "teammate-third"]);
    chat.turns[0]?.end();
    await settle();
    expect(chat.turns.map((turn) => turn.key)).toEqual(["turn-one"]);
    expect(chat.store.countQueued()).toBe(0);
  });

  it("takes a turn of its own once the run ends without resuming", async () => {
    open();
    chat.setTurnsTake(false);
    chat.agentWrites("turn-one");
    await settle();

    chat.agentWrites("teammate-waiting", "interrupt");
    await settle(ARMED_STEER_MAX_WAIT_MS + 15_000);
    expect(chat.turns.map((turn) => turn.key)).toEqual(["turn-one"]);

    chat.setTurnsTake(true);
    chat.turns[0]?.end();
    await settle();
    expect(chat.turns.map((turn) => turn.key)).toEqual(["turn-one", "teammate-waiting"]);
    chat.turns[1]?.end();
    await settle();
    expect(chat.store.countQueued()).toBe(0);
  });

  it("stays withdrawable past two minutes while a later teammate message still joins", async () => {
    open();
    chat.setTurnsTake(false);
    chat.agentWrites("turn-one");
    await settle();

    chat.agentWrites("teammate-withdrawn", "interrupt");
    await settle(ARMED_STEER_MAX_WAIT_MS + 15_000);
    chat.agentWrites("teammate-kept", "interrupt");
    expect(chat.service.cancel({ sessionKey: SESSION_KEY, idempotencyKey: "teammate-withdrawn" })).toMatchObject({
      cancelled: true,
    });
    await settle(ARMED_STEER_MAX_WAIT_MS);

    chat.turns[0].takes = true;
    signalEmbeddedRunSteerabilityChange(SESSION_ID);
    await settle();
    expect(chat.turns[0]?.read).toEqual(["teammate-kept"]);
    chat.turns[0]?.end();
    await settle();
    expect(chat.turns.map((turn) => turn.key)).toEqual(["turn-one"]);
    expect(chat.store.countQueued()).toBe(0);
  });

  it("enforces origin checks on re-offer: T1 then OP join a lock-started turn, and T2 runs as its own turn", async () => {
    open({ lockTurnKey: "lock-turn" });
    chat.setTurnsTake(false);
    chat.startsElsewhere("lock-turn");
    await settle();

    chat.agentWrites("T1", "interrupt");
    await settle(ARMED_STEER_MAX_WAIT_MS + 15_000);
    chat.operatorWrites("OP");
    chat.agentWrites("T2", "interrupt");
    await settle(ARMED_STEER_MAX_WAIT_MS);
    expect(chat.turns.map((turn) => turn.key)).toEqual(["lock-turn"]);
    expect(chat.turns[0]?.read).toEqual([]);

    chat.turns[0].takes = true;
    signalEmbeddedRunSteerabilityChange(SESSION_ID);
    await settle();
    expect(chat.turns.map((turn) => turn.key)).toEqual(["lock-turn"]);
    expect(chat.turns[0]?.read).toEqual(["T1", "OP"]);

    chat.turns[0]?.end();
    await settle();
    expect(chat.turns.map((turn) => turn.key)).toEqual(["lock-turn", "T2"]);
    chat.turns[1]?.end();
    await settle();
    expect(chat.store.countQueued()).toBe(0);
  });

  it("lets Stop put the operator ahead of a teammate message armed past two minutes", async () => {
    open({ ownerOperatorTurns: true });
    chat.setTurnsTake(false);
    chat.agentWrites("turn-one");
    await settle();

    chat.agentWrites("teammate-armed", "interrupt");
    await settle(ARMED_STEER_MAX_WAIT_MS + 15_000);
    chat.operatorWrites("operator-after-stop");
    await settle();
    expect(chat.turns.map((turn) => turn.key)).toEqual(["turn-one"]);

    chat.setTurnsTake(true);
    chat.stopReply();
    await settle();
    expect(chat.turns.map((turn) => turn.key)).toEqual(["turn-one", "operator-after-stop"]);
    expect(chat.turns[1]?.read).toEqual([]);

    chat.turns[1]?.end();
    await settle();
    expect(chat.turns.map((turn) => turn.key)).toEqual(["turn-one", "operator-after-stop", "teammate-armed"]);
    chat.turns[2]?.end();
    await settle();
    expect(chat.store.countQueued()).toBe(0);
  });

  it("stops re-arming a teammate message on max_wait once a halt fence is raised", async () => {
    open();
    chat.setTurnsTake(false);
    chat.startsElsewhere("turn-one");
    await settle();

    chat.agentWrites("teammate-fenced", "interrupt");
    await settle(ARMED_STEER_MAX_WAIT_MS + 15_000);
    expect(__testingArmedSteers.size()).toBe(1);

    fenceSessionForHalt(SESSION_KEY);
    await settle(ARMED_STEER_MAX_WAIT_MS - 10_000);
    expect(__testingArmedSteers.size()).toBe(0);
    expect(chat.turns.map((turn) => turn.key)).toEqual(["turn-one"]);
    expect(chat.store.countQueued()).toBe(1);

    chat.turns[0].takes = true;
    signalEmbeddedRunSteerabilityChange(SESSION_ID);
    await settle();
    expect(chat.turns[0]?.read).toEqual([]);
  });
});

describe("a Stop with messages waiting", () => {
  it("runs the operator's together, before an older one from an agent", async () => {
    open();
    chat.setTurnsTake(false);
    chat.agentWrites("turn-one");
    await settle();
    chat.setTurnsTake(true);
    chat.agentWrites("from-an-agent");
    chat.operatorWrites("written-first");
    chat.operatorWrites("written-second");
    await settle();

    chat.stopReply();
    await settle();
    expect(chat.turns.map((turn) => turn.key)).toEqual(["turn-one", "written-first"]);
    expect(chat.turns[1]?.read).toEqual(["written-second"]);
    expect(chat.snapshot().paused).toBe(false);

    chat.turns[1]?.end();
    await settle();
    expect(chat.turns.map((turn) => turn.key)).toEqual(["turn-one", "written-first", "from-an-agent"]);
  });
});

describe("a steer that restarts the session with messages waiting", () => {
  it.each(["the operator", "a teammate"])("reads what %s wrote in its order, after the steer", async (writer) => {
    open({ picture: "with-a-picture" });
    const writes = (key: string) =>
      writer === "the operator" ? chat.operatorWrites(key) : chat.agentWrites(key, "interrupt");
    chat.setTurnsTake(false);
    chat.startsElsewhere("turn-one");
    await settle();
    writes("with-a-picture");
    await settle();
    writes("written-second");
    await settle();
    expect(chat.turns.map((turn) => turn.key)).toEqual(["turn-one"]);
    expect(chat.handedOver).toEqual(["with-a-picture"]);

    chat.setTurnsTake(true);
    chat.steerRestarts();
    await settle();
    for (let ended = 0; ended < 4; ended += 1) {
      chat.turns.at(-1)?.end();
      await settle();
    }

    const readInOrder = chat.turns.flatMap((turn) => [turn.key, ...turn.read]);
    expect(readInOrder).toEqual(["turn-one", "steer", "with-a-picture", "written-second"]);
    expect(chat.store.countQueued()).toBe(0);
  });
});

describe("messages waiting when the gateway restarts", () => {
  it("runs one that was marked refused, and the ones behind it", async () => {
    chat = createChat();
    const refused = chat.operatorWrites("written-refused");
    chat.store.updateComposerItemFields({
      deliveryId: refused.deliveryId,
      sessionKey: SESSION_KEY,
      steerRejectReason: "not_streaming",
    });
    chat.operatorWrites("written-behind");

    chat.restart();
    await settle();
    expect(chat.turns.map((turn) => turn.key)).toEqual(["written-refused"]);
    expect(chat.turns[0]?.read).toEqual(["written-behind"]);
    chat.turns[0]?.end();
    await settle();
    expect(chat.store.countQueued()).toBe(0);
  });

  it("keeps a paused queue paused until the operator writes again, then runs it in order", async () => {
    chat = createChat();
    chat.operatorWrites("held");
    chat.service.pauseComposerQueue({ sessionKey: SESSION_KEY, pauseReason: "user" });

    chat.restart();
    await settle();
    expect(chat.turns).toEqual([]);
    expect(chat.snapshot().items.map((item) => item.state)).toEqual(["paused"]);

    chat.operatorWrites("written-next");
    await settle();
    expect(chat.turns.map((turn) => turn.key)).toEqual(["held"]);
    expect(chat.turns[0]?.read).toEqual(["written-next"]);
  });
});

describe("a message that fails", () => {
  it("holds only itself, also through a Stop, until it is tried again", async () => {
    open({ failTurnOf: "broken" });
    chat.operatorWrites("broken", "defer");
    chat.operatorWrites("fine");
    await settle();

    expect(chat.turns.map((turn) => turn.key)).toEqual(["fine"]);
    expect(chat.snapshot().paused).toBe(false);
    const failed = chat.snapshot().items.find((item) => item.idempotencyKey === "broken");
    expect(failed).toMatchObject({ state: "failed", deliveryIssue: "the file is too large", editable: true });

    chat.stopReply();
    await settle();
    expect(chat.turns).toHaveLength(1);
    expect(chat.snapshot().items.map((item) => item.state)).toEqual(["failed"]);

    chat.repair();
    chat.service.resumeComposerQueue({ sessionKey: SESSION_KEY });
    await settle();
    expect(chat.turns.map((turn) => turn.key)).toEqual(["fine", "broken"]);
  });

  it("a settings change that fails still holds what comes after it", async () => {
    open();
    chat.service.upsertComposerSessionSettings({
      sessionKey: SESSION_KEY,
      idempotencyKey: "settings",
      patch: { model: "openai/gone" },
      author: { ownerAuthority: true },
    });
    chat.operatorWrites("on-the-new-model");
    await settle();

    expect(chat.turns).toEqual([]);
    expect(chat.snapshot()).toMatchObject({ paused: true, pauseReason: "error" });
  });
});
