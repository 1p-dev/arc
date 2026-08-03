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
  appendInlineUserTurnRejectionSystemEntry: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../../gateway/session-utils.js", () => ({
  loadSessionEntry: mocks.loadSessionEntry,
}));

vi.mock("../steering.js", () => ({
  steerSystemEntryIntoActiveRun: mocks.steerSystemEntryIntoActiveRun,
  steerIntoActiveRun: mocks.steerIntoActiveRun,
}));

vi.mock("../../gateway/system-entry.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../gateway/system-entry.js")>();
  return {
    ...original,
    appendSystemEntryInSessionLane: mocks.appendSystemEntryInSessionLane,
  };
});

vi.mock("../../gateway/inline-user-turn-limit.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../gateway/inline-user-turn-limit.js")>();
  return {
    ...original,
    appendInlineUserTurnRejectionSystemEntry: mocks.appendInlineUserTurnRejectionSystemEntry,
  };
});

import { createGatewaySessionInputDeliveryService } from "./gateway.js";

const databases: Array<{ close(): void }> = [];

afterEach(() => {
  mocks.loadSessionEntry.mockClear();
  mocks.steerSystemEntryIntoActiveRun.mockClear();
  mocks.steerIntoActiveRun.mockClear();
  mocks.appendSystemEntryInSessionLane.mockClear();
  mocks.appendInlineUserTurnRejectionSystemEntry.mockClear();
  for (const db of databases.splice(0)) db.close();
});

describe("trusted session input run authority", () => {
  it("rejects oversized user text before SQLite enqueue and queues only the warning", async () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migrateEasyDb(db);
    const service = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      logger: { warn: vi.fn() },
      subagent: {
        waitForRun: vi.fn(async () => ({ status: "ok" as const })),
      },
      runFromStoredAuthority: vi.fn(async () => ({ runId: "unused" })),
    });
    await expect(
      service.deliver({
        sessionKey: "agent:main:main",
        idempotencyKey: "oversized-turn-1",
        input: { kind: "user", text: "x".repeat(30_721) },
      }),
    ).rejects.toMatchObject({
      code: "inline_user_turn_rejected",
      details: {
        inlineUserTurnRejected: true,
        attemptedBytes: 30_721,
        limitBytes: 30_720,
      },
    });
    expect(db.prepare("SELECT COUNT(*) AS count FROM session_input_queue").get()).toMatchObject({
      count: 0,
    });
    expect(mocks.appendInlineUserTurnRejectionSystemEntry).toHaveBeenCalledWith({
      sessionKey: "agent:main:main",
      rejection: { attemptedBytes: 30_721, limitBytes: 30_720 },
      idempotencyKey: "oversized-turn-1:inline-user-turn-rejected",
      sessionEntry: { sessionId: "main-session" },
      storePath: "missing-sessions.db",
      agentId: "main",
    });
  });

  it("does not count a validated pasted-text attachment manifest as inline text", async () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migrateEasyDb(db);
    const service = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      logger: { warn: vi.fn() },
      subagent: {
        waitForRun: vi.fn(async () => ({ status: "ok" as const })),
      },
      runFromStoredAuthority: vi.fn(async () => ({ runId: "unused" })),
    });
    const manifest = `<chat-attachments>${JSON.stringify([
      {
        workspaceId: "workspace-1",
        path: "uploads/pasted-text.txt",
        fileName: "pasted-text.txt",
        mimeType: "text/plain",
        size: 900_000,
      },
    ])}</chat-attachments>`;

    const receipt = await service.deliver({
      sessionKey: "agent:main:main",
      idempotencyKey: "attachment-turn-1",
      input: { kind: "user", text: `${"x".repeat(30_720)}\n\n${manifest}` },
    });

    expect(receipt.status).toBe("queued");
    expect(mocks.appendInlineUserTurnRejectionSystemEntry).not.toHaveBeenCalled();
  });

  it("uses the trusted pre-transformation byte count for attachment-derived text", async () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migrateEasyDb(db);
    const service = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      logger: { warn: vi.fn() },
      subagent: {
        waitForRun: vi.fn(async () => ({ status: "ok" as const })),
      },
      runFromStoredAuthority: vi.fn(async () => ({ runId: "unused" })),
    });

    const receipt = await service.deliver({
      sessionKey: "agent:main:main",
      idempotencyKey: "attachment-transcript-1",
      input: {
        kind: "user",
        text: "derived transcript ".repeat(2_000),
        inlineTextBytes: 14,
      },
    });

    expect(receipt.status).toBe("queued");
    expect(db.prepare("SELECT COUNT(*) AS count FROM session_input_queue").get()).toMatchObject({
      count: 1,
    });
    expect(mocks.appendInlineUserTurnRejectionSystemEntry).not.toHaveBeenCalled();
  });

  it("keeps accepted system-input delivery synchronous", () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migrateEasyDb(db);
    const service = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      logger: { warn: vi.fn() },
      subagent: {
        waitForRun: vi.fn(async () => ({ status: "ok" as const })),
      },
      runFromStoredAuthority: vi.fn(async () => ({ runId: "unused" })),
    });

    const receipt = service.deliver({
      sessionKey: "agent:main:main",
      idempotencyKey: "system-input-1",
      input: {
        kind: "system",
        type: "tool-call-recovery",
        text: "Recover the malformed tool call.",
      },
    });

    expect(receipt).not.toBeInstanceOf(Promise);
    expect(receipt).toMatchObject({ status: "queued" });
  });

  it("reconciles aliases against the canonical queued chat and scopes missing results", async () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migrateEasyDb(db);
    const store = createSessionInputQueueStore(db);
    const service = createGatewaySessionInputDeliveryService({
      store,
      logger: { warn: vi.fn() },
      subagent: {
        waitForRun: vi.fn(async () => ({ status: "ok" as const })),
      },
      runFromStoredAuthority: vi.fn(async () => ({ runId: "unused" })),
    });
    const canonical = {
      cfg: { agents: { list: [{ id: "main", default: true }] } },
      entry: { sessionId: "voice-session" },
      canonicalKey: "agent:main:aa:voice-chat",
      storePath: "missing-sessions.db",
    };
    mocks.loadSessionEntry.mockReturnValueOnce(canonical).mockReturnValueOnce(canonical);

    await service.deliver({
      sessionKey: "agent:main:voice-chat-alias",
      idempotencyKey: "voice-message-1",
      input: { kind: "user", text: "Voice transcript" },
    });

    expect(
      service.deliveryStatus({
        sessionKey: "agent:main:voice-chat-alias",
        idempotencyKey: "voice-message-1",
      }),
    ).toMatchObject({ status: "queued", deliveryId: expect.any(String) });
    expect(
      store.deliveryStatus({
        sessionKey: "agent:main:voice-chat-alias",
        idempotencyKey: "voice-message-1",
      }),
    ).toEqual({ status: "missing" });

    mocks.loadSessionEntry.mockReturnValueOnce({
      cfg: canonical.cfg,
      entry: { sessionId: "" },
      canonicalKey: "agent:main:missing",
      storePath: "missing-sessions.db",
    });
    expect(
      service.deliveryStatus({
        sessionKey: "agent:main:missing",
        idempotencyKey: "voice-message-1",
      }),
    ).toEqual({ status: "missing" });
  });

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

    const receipt = await service.deliverWithRunAuthority(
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
    const receipt = await service.deliver({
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

  it("preserves an authorised session model override across durable queue recovery", async () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migrateEasyDb(db);
    const run = vi.fn(async (_params: SubagentRunParams) => ({ runId: "model-run" }));
    const storedAuthorization = vi.fn(
      async (
        params: SubagentRunParams,
        _runAuthority?: "owner",
        modelOverrideAuthorized?: true,
      ) => {
        expect(modelOverrideAuthorized).toBe(true);
        return await run(params);
      },
    );
    const service = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      logger: { warn: vi.fn() },
      subagent: {
        waitForRun: vi.fn(async () => ({ status: "ok" as const })),
      },
      runFromStoredAuthority: storedAuthorization,
    });

    const receipt = await service.deliverWithModelOverrideAuthorization({
      sessionKey: "agent:main:main",
      idempotencyKey: "voice-message:model-override",
      input: {
        kind: "user",
        text: "Voice transcript",
        sessionOverrides: {
          model: "openai/gpt-5.2",
          thinkingLevel: "high",
          fastMode: true,
        },
      },
    });
    const stored = db
      .prepare("SELECT payload_json FROM session_input_queue WHERE delivery_id = ?")
      .get(receipt.deliveryId) as { payload_json: string };
    expect(JSON.parse(stored.payload_json)).toMatchObject({
      steerMode: "defer",
      modelOverrideAuthorized: true,
      input: {
        sessionOverrides: {
          model: "openai/gpt-5.2",
          thinkingLevel: "high",
          fastMode: true,
        },
      },
    });

    service.start();
    await service.drainNow();
    await service.waitForIdle();
    service.stop();

    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionOverrides: {
          model: "openai/gpt-5.2",
          thinkingLevel: "high",
          fastMode: true,
        },
      }),
    );
    expect(mocks.steerIntoActiveRun).not.toHaveBeenCalled();
  });
});
