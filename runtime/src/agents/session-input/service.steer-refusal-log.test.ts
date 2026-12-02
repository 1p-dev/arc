import { afterEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { createSessionInputDeliveryService } from "./service.js";
import { createSessionInputQueueStore } from "./store.js";

const databases: Array<{ close(): void }> = [];

afterEach(() => {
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
});
