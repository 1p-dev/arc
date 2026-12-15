import { afterEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { __testing, setActiveEmbeddedRun } from "../pi-embedded-runner/runs.js";
import { __testingPendingSteers } from "../steering-pending.js";
import { steerIntoActiveRun } from "../steering.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";
import { createSessionInputDeliveryService } from "./service.js";
import { createSessionInputQueueStore } from "./store.js";

const databases: Array<{ close(): void }> = [];

afterEach(() => {
  __testing.resetActiveEmbeddedRuns();
  __testingPendingSteers.reset();
  resetRunTurnOriginsForTest();
  for (const db of databases.splice(0)) {
    db.close();
  }
});

describe("session-input steer refusal logging", () => {
  it("records reason= on evt=session-input-steer at info when an interrupt steer is refused", async () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
    const store = createSessionInputQueueStore(db);
    const infoLines: string[] = [];
    const runTurn = vi.fn(async () => undefined);
    const service = createSessionInputDeliveryService({
      store,
      logger: {
        info: (msg) => infoLines.push(msg),
        warn: vi.fn(),
      },
      hasPersisted: () => false,
      trySteer: (_item, callbacks) => {
        callbacks.onRefused?.("origin_mismatch");
        return false;
      },
      runTurn,
      appendFailureNotice: vi.fn(async () => {}),
      pollMs: 25,
    });
    service.start();
    try {
      service.deliver({
        sessionKey: "agent:daedalus:subagent:a2a-d49d3ed0",
        idempotencyKey: "teammate:toolu_1",
        steerMode: "interrupt",
        input: {
          kind: "user",
          text: "Pool 33 ready",
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey: "agent:ops-manager:subagent:lead",
            sourceTool: "teammate",
          },
        },
      });
      await vi.waitFor(() => {
        expect(
          infoLines.some((line) => line.includes("evt=session-input-steer") && line.includes("worker=interrupt")),
        ).toBe(true);
      });
      const steerLine = infoLines.find(
        (line) => line.includes("evt=session-input-steer") && line.includes("worker=interrupt"),
      );
      expect(steerLine).toContain("accepted=false armed=false reason=origin_mismatch");
    } finally {
      service.stop();
    }
  });

  it("omits reason= on evt=session-input-steer when the steer is accepted", async () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
    const store = createSessionInputQueueStore(db);
    const infoLines: string[] = [];
    const service = createSessionInputDeliveryService({
      store,
      logger: {
        info: (msg) => infoLines.push(msg),
        warn: vi.fn(),
      },
      hasPersisted: () => false,
      trySteer: (_item, callbacks) => {
        queueMicrotask(() => callbacks.onDrained());
        return true;
      },
      runTurn: vi.fn(async () => undefined),
      appendFailureNotice: vi.fn(async () => {}),
      pollMs: 25,
    });
    service.start();
    try {
      service.deliver({
        sessionKey: "agent:daedalus:subagent:a2a-d49d3ed0",
        idempotencyKey: "teammate:toolu_2",
        steerMode: "interrupt",
        input: {
          kind: "user",
          text: "Pool 34 ready",
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey: "agent:ops-manager:subagent:lead",
            sourceTool: "teammate",
          },
        },
      });
      await vi.waitFor(() => {
        expect(infoLines.some((line) => line.includes("evt=session-input-steer"))).toBe(true);
      });
      const steerLine = infoLines.find((line) => line.includes("evt=session-input-steer"));
      expect(steerLine).toContain("accepted=true armed=false");
      expect(steerLine).not.toContain("reason=");
    } finally {
      service.stop();
    }
  });

  it("delivers an inside-origin teammate reply right after a live owner turn ends without dropping or waiting for another owner message", async () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
    const store = createSessionInputQueueStore(db);
    const sessionKey = "agent:main:main";
    const sessionId = "sid-owner-live";
    const runId = "run-owner-live";
    const steeredIntoOwnerTurn: unknown[] = [];
    const deliveredTurns: string[] = [];

    // Active live owner turn holding the session lane.
    setActiveEmbeddedRun(
      sessionId,
      {
        queueMessage: async () => {},
        steerCustom: (message) => {
          steeredIntoOwnerTurn.push(message);
          return { role: "custom", ...message };
        },
        steerMessage: (message) => {
          steeredIntoOwnerTurn.push(message);
          return message;
        },
        isStreaming: () => true,
        isCompacting: () => false,
        abort: () => {},
        ownerTurn: true,
        runId,
      },
      sessionKey,
      "main",
    );
    const releaseOrigin = holdRunTurnOrigin(runId, { origin: "operator", passedOn: false }, sessionKey);

    let finishOwnerTurn!: () => void;
    const ownerTurnGate = new Promise<void>((resolve) => {
      finishOwnerTurn = resolve;
    });
    let queuedBehindOwnerTurn!: () => void;
    const turnQueued = new Promise<void>((resolve) => {
      queuedBehindOwnerTurn = resolve;
    });

    const service = createSessionInputDeliveryService({
      store,
      logger: { info: vi.fn(), warn: vi.fn() },
      hasPersisted: () => false,
      trySteer: (item, callbacks) => {
        if (item.payload.input.kind !== "user") {
          return false;
        }
        return steerIntoActiveRun(sessionId, item.payload.input.text, {
          source: "inter_session",
          sessionKey,
          steerId: item.deliveryId,
          inputProvenance: item.payload.input.inputProvenance,
          onDrained: callbacks.onDrained,
          onLost: callbacks.onLost,
          onRejected: callbacks.onRefused,
        });
      },
      runTurn: async (item) => {
        queuedBehindOwnerTurn();
        // Wait for the active owner turn to release the session lane, then execute immediately.
        await ownerTurnGate;
        if (item.payload.input.kind === "user") {
          deliveredTurns.push(item.payload.input.text);
        }
      },
      appendFailureNotice: vi.fn(async () => {}),
      pollMs: 25,
    });
    service.start();
    try {
      service.deliver({
        sessionKey,
        idempotencyKey: "teammate:owner-turn-queued-1",
        steerMode: "interrupt",
        input: {
          kind: "user",
          text: "Worker finished the build check.",
          inputProvenance: {
            kind: "inter_session",
            origin: "operator",
            sourceSessionKey: "agent:worker:subagent:a2a-1",
            sourceTool: "teammate",
          },
        },
      });

      // Steer is refused by refuseOwnerTurn; FIFO immediately queues runTurn behind the owner turn.
      await turnQueued;
      expect(steeredIntoOwnerTurn).toEqual([]);
      expect(deliveredTurns).toEqual([]);

      // Owner turn ends (no further owner message sent): teammate reply runs immediately and settles processed.
      __testing.resetActiveEmbeddedRuns();
      releaseOrigin();
      finishOwnerTurn();

      await vi.waitFor(() => {
        expect(
          store.deliveryStatus({
            sessionKey,
            idempotencyKey: "teammate:owner-turn-queued-1",
          }).status,
        ).toBe("processed");
      });
      expect(deliveredTurns).toEqual(["Worker finished the build check."]);
    } finally {
      releaseOrigin();
      service.stop();
    }
  });
});
