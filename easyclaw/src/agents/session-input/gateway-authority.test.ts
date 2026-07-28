import { afterEach, describe, expect, it, vi } from "vitest";
import { migrateEasyDb } from "../../easy-db/schema.js";
import { requireNodeSqlite } from "../../memory/sqlite.js";
import type { SubagentRunParams } from "../../plugins/runtime/types.js";
import { createSessionInputQueueStore } from "./store.js";

const mocks = vi.hoisted(() => ({
  loadSessionEntry: vi.fn((sessionKey: string) => ({
    cfg: { agents: { list: [{ id: "main", default: true }] } },
    entry: { sessionId: "main-session" },
    canonicalKey: sessionKey,
    storePath: "missing-sessions.db",
  })),
  steerSystemEntryIntoActiveRun: vi.fn(() => false),
  steerIntoActiveRun: vi.fn(() => false),
  appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../../gateway/session-utils.js", () => ({
  loadSessionEntry: mocks.loadSessionEntry,
}));

vi.mock("../steering.js", () => ({
  steerSystemEntryIntoActiveRun: mocks.steerSystemEntryIntoActiveRun,
  steerIntoActiveRun: mocks.steerIntoActiveRun,
}));

vi.mock("../../gateway/system-entry.js", () => ({
  appendSystemEntryInSessionLane: mocks.appendSystemEntryInSessionLane,
}));

import { createGatewaySessionInputDeliveryService } from "./gateway.js";

const databases: Array<{ close(): void }> = [];

afterEach(() => {
  mocks.loadSessionEntry.mockClear();
  mocks.steerSystemEntryIntoActiveRun.mockClear();
  mocks.steerIntoActiveRun.mockClear();
  mocks.appendSystemEntryInSessionLane.mockClear();
  for (const db of databases.splice(0)) db.close();
});

describe("trusted session input run authority", () => {
  it("survives the durable queue and uses only the owner-authorised runner", async () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migrateEasyDb(db);
    const ordinaryRun = vi.fn(async (_params: SubagentRunParams) => ({ runId: "ordinary-run" }));
    const ownerRun = vi.fn(async (_params: SubagentRunParams) => ({ runId: "owner-run" }));
    const service = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      logger: { warn: vi.fn() },
      subagent: {
        waitForRun: vi.fn(async () => ({ status: "ok" as const })),
      },
      runFromStoredAuthority: (params, runAuthority) =>
        runAuthority === "owner" ? ownerRun(params) : ordinaryRun(params),
    });

    const receipt = service.deliverWithRunAuthority(
      {
        sessionKey: "agent:main:main",
        idempotencyKey: "connection-status:connected",
        input: {
          kind: "system",
          type: "connection-status",
          text: "Connection ready",
        },
      },
      "owner",
    );
    const stored = db
      .prepare("SELECT payload_json FROM session_input_queue WHERE delivery_id = ?")
      .get(receipt.deliveryId) as { payload_json: string };
    expect(receipt).not.toHaveProperty("runDispatchId");
    const storedPayload = JSON.parse(stored.payload_json) as {
      runDispatchId: string;
      steerMode?: string;
      runAuthority?: string;
    };
    expect(storedPayload).toMatchObject({
      steerMode: "defer",
      runAuthority: "owner",
    });
    expect(storedPayload.runDispatchId).toEqual(expect.any(String));
    expect(storedPayload.runDispatchId).not.toBe(receipt.deliveryId);

    service.start();
    await service.drainNow();
    await service.waitForIdle();
    service.stop();

    expect(ownerRun).toHaveBeenCalledOnce();
    expect(ownerRun.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: "agent:main:main",
      idempotencyKey: storedPayload.runDispatchId,
      clientMessageId: "connection-status:connected",
      inputSystemEntry: {
        type: "connection-status",
        idempotencyKey: "connection-status:connected",
      },
    });
    expect(ordinaryRun).not.toHaveBeenCalled();
    expect(mocks.steerSystemEntryIntoActiveRun).not.toHaveBeenCalled();
  });

  it("keeps the semantic agent run identity for a legacy queued row", async () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migrateEasyDb(db);
    const ordinaryRun = vi.fn(async (params: SubagentRunParams) => ({
      runId: params.idempotencyKey ?? "missing-run-id",
    }));
    const service = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      logger: { warn: vi.fn() },
      subagent: {
        waitForRun: vi.fn(async () => ({ status: "ok" as const })),
      },
      runFromStoredAuthority: (params) => ordinaryRun(params),
    });
    const receipt = service.deliver({
      sessionKey: "agent:main:main",
      idempotencyKey: "legacy-callback-key",
      input: {
        kind: "system",
        type: "connection-status",
        text: "Legacy connection update",
      },
    });
    const stored = db
      .prepare("SELECT payload_json FROM session_input_queue WHERE delivery_id = ?")
      .get(receipt.deliveryId) as { payload_json: string };
    const payload = JSON.parse(stored.payload_json) as Record<string, unknown>;
    delete payload.runDispatchId;
    db.prepare("UPDATE session_input_queue SET payload_json = ? WHERE delivery_id = ?").run(
      JSON.stringify(payload),
      receipt.deliveryId,
    );

    service.start();
    await service.drainNow();
    await service.waitForIdle();
    service.stop();

    expect(ordinaryRun).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: "legacy-callback-key",
        clientMessageId: "legacy-callback-key",
      }),
    );
  });
});
