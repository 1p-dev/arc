import { afterEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import type { SubagentRunParams } from "../../plugins/runtime/types.js";
import { createSessionInputQueueStore } from "./store.js";
import { type SessionInput, SessionInputTargetNotFoundError } from "./types.js";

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
  for (const db of databases.splice(0)) {
    db.close();
  }
});

describe("trusted session input run authority", () => {
  it("rejects delivery to an existing session whose agent is no longer registered", () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
    mocks.loadSessionEntry.mockReturnValueOnce({
      cfg: { agents: { list: [{ id: "main", default: true }] } },
      entry: { sessionId: "ghost-session" },
      canonicalKey: "agent:ghost:subagent:stale",
      storePath: "missing-sessions.db",
    });
    const service = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      logger: { warn: vi.fn() },
      subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
      runFromStoredAuthority: vi.fn(async () => ({ runId: "unused" })),
    });

    let thrown: unknown;
    try {
      void service.deliver({
        sessionKey: "agent:ghost:subagent:stale",
        idempotencyKey: "stale-agent-delivery",
        input: { kind: "user", text: "do not dispatch" },
      });
    } catch (error) {
      thrown = error;
    }
    // The TYPE is a settle contract: gateway-restart recovery (active-runs.ts)
    // discards a stale run marker only on SessionInputTargetNotFoundError, so
    // demoting this to a plain Error would retry that marker on every boot.
    expect(thrown).toBeInstanceOf(SessionInputTargetNotFoundError);
    expect((thrown as Error).message).toBe('target agent "ghost" is no longer registered');
    expect(db.prepare("SELECT COUNT(*) AS count FROM session_input_queue").get()).toMatchObject({
      count: 0,
    });
  });

  it("rejects generic delivery to the reserved passthrough runtime", () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
    mocks.loadSessionEntry.mockReturnValueOnce({
      cfg: {
        agents: {
          list: [
            { id: "main", default: true },
            { id: "passthrough", default: false },
          ],
        },
      },
      entry: { sessionId: "passthrough-session" },
      canonicalKey: "agent:passthrough:main",
      storePath: "missing-sessions.db",
    });
    const service = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      logger: { warn: vi.fn() },
      subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
      runFromStoredAuthority: vi.fn(async () => ({ runId: "unused" })),
    });

    expect(() =>
      service.deliver({
        sessionKey: "agent:passthrough:main",
        idempotencyKey: "passthrough-delivery",
        input: { kind: "user", text: "do not dispatch" },
      }),
    ).toThrow('target agent "passthrough" is no longer registered');
    expect(db.prepare("SELECT COUNT(*) AS count FROM session_input_queue").get()).toMatchObject({
      count: 0,
    });
  });

  it("rejects oversized user text before SQLite enqueue and queues only the warning", async () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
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
    migratePlayerOneDb(db);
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
    migratePlayerOneDb(db);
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

  it("prepares workspace media before dispatch and preserves run options", async () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
    const prepareAttachments = vi.fn(async () => ({
      agentId: "main",
      message: "Prepared transcript\n\nOriginal request",
      attachments: [
        {
          type: "image" as const,
          mimeType: "image/png",
          fileName: "diagram.png",
          content: "aW1hZ2U=",
        },
      ],
    }));
    const completeAttachmentPreparation = vi.fn(async () => undefined);
    const run = vi.fn(async (_params: SubagentRunParams) => ({ runId: "attachment-run" }));
    const service = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      logger: { warn: vi.fn() },
      subagent: {
        waitForRun: vi.fn(async () => ({ status: "ok" as const })),
      },
      runFromStoredAuthority: (params) => run(params),
      prepareAttachments,
      completeAttachmentPreparation,
    });
    const attachment = {
      workspaceId: "workspace-1",
      path: "attachments/interview.m4a",
      fileName: "interview.m4a",
      mimeType: "audio/mp4",
      size: 2_000_000,
    };

    const receipt = await service.deliver({
      sessionKey: "agent:main:main",
      idempotencyKey: "attachment-turn-2",
      steerMode: "defer",
      input: {
        kind: "user",
        text: "Original request",
        attachments: [attachment],
        extraSystemPrompt: "Keep speaker labels.",
        sessionOverrides: { thinkingLevel: "high" },
      },
    });
    service.start();
    await service.drainNow();
    await service.waitForIdle();
    service.stop();

    expect(prepareAttachments).toHaveBeenCalledWith(
      expect.objectContaining({
        deliveryId: receipt.deliveryId,
        sessionKey: "agent:main:main",
        message: "Original request",
        attachments: [attachment],
        signal: expect.any(AbortSignal),
      }),
    );
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Prepared transcript\n\nOriginal request",
        attachments: [
          {
            mimeType: "image/png",
            fileName: "diagram.png",
            content: "aW1hZ2U=",
          },
        ],
        extraSystemPrompt: "Keep speaker labels.",
        sessionOverrides: { thinkingLevel: "high" },
        clientMessageId: "attachment-turn-2",
      }),
    );
    expect(completeAttachmentPreparation).toHaveBeenCalledWith({
      deliveryId: receipt.deliveryId,
    });
    expect(mocks.steerIntoActiveRun).not.toHaveBeenCalled();
  });

  it("dispatches a prepared large audio transcript as a typed system turn", async () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
    const prepareAttachments = vi.fn(async () => ({
      agentId: "main",
      message: "",
      attachments: [],
      systemEntry: {
        type: "audio-transcript-ready" as const,
        severity: "info" as const,
        text: "The operator's audio transcript is ready.",
        data: {
          source: "audio-transcript",
          path: "attachments/transcripts/audio-transcript-delivery.txt",
          bytes: 142_271,
          audioCount: 1,
        },
      },
    }));
    const completeAttachmentPreparation = vi.fn(async () => undefined);
    const run = vi.fn(async (_params: SubagentRunParams) => ({ runId: "audio-run" }));
    const service = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      logger: { warn: vi.fn() },
      subagent: {
        waitForRun: vi.fn(async () => ({ status: "ok" as const })),
      },
      runFromStoredAuthority: (params) => run(params),
      prepareAttachments,
      completeAttachmentPreparation,
    });

    await service.deliver({
      sessionKey: "agent:main:main",
      idempotencyKey: "audio-transcript-turn-1",
      steerMode: "defer",
      input: {
        kind: "user",
        text: "Audio attachment",
        attachments: [
          {
            workspaceId: "workspace-1",
            path: "attachments/interview.m4a",
            fileName: "interview.m4a",
            mimeType: "audio/mp4",
            size: 2_000_000,
          },
        ],
      },
    });
    service.start();
    await service.drainNow();
    await service.waitForIdle();
    service.stop();

    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "",
        clientMessageId: "audio-transcript-turn-1",
        inputSystemEntry: {
          type: "audio-transcript-ready",
          severity: "info",
          text: "The operator's audio transcript is ready.",
          data: expect.objectContaining({
            path: "attachments/transcripts/audio-transcript-delivery.txt",
            bytes: 142_271,
          }),
          idempotencyKey: "audio-transcript-turn-1",
        },
      }),
    );
    expect(mocks.steerIntoActiveRun).not.toHaveBeenCalled();
    expect(completeAttachmentPreparation).toHaveBeenCalledOnce();
  });

  it("cleans attachment checkpoints when a queued delivery is cancelled", async () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
    const failAttachmentPreparation = vi.fn(async () => undefined);
    const service = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      logger: { warn: vi.fn() },
      subagent: {
        waitForRun: vi.fn(async () => ({ status: "ok" as const })),
      },
      runFromStoredAuthority: vi.fn(async () => ({ runId: "unused" })),
      failAttachmentPreparation,
    });
    const receipt = await service.deliver({
      sessionKey: "agent:main:main",
      idempotencyKey: "attachment-cancel-1",
      steerMode: "defer",
      input: {
        kind: "user",
        text: "Transcribe this",
        attachments: [
          {
            workspaceId: "workspace-1",
            path: "attachments/interview.m4a",
            fileName: "interview.m4a",
            mimeType: "audio/mp4",
            size: 2_000_000,
          },
        ],
      },
    });

    await expect(
      service.cancel({
        sessionKey: "agent:main:main",
        idempotencyKey: "attachment-cancel-1",
      }),
    ).resolves.toEqual({ cancelled: true, deliveryId: receipt.deliveryId });
    expect(failAttachmentPreparation).toHaveBeenCalledWith({
      deliveryId: receipt.deliveryId,
    });
    expect(
      service.deliveryStatus({
        sessionKey: "agent:main:main",
        idempotencyKey: "attachment-cancel-1",
      }),
    ).toEqual({ status: "dropped", deliveryId: receipt.deliveryId });
  });

  it("keeps accepted system-input delivery synchronous", () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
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

  it("starts a scheduled callback's turn with the origin of the turn that set it, and another entry with none", async () => {
    const runFor = async (input: SessionInput) => {
      const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
      databases.push(db);
      migratePlayerOneDb(db);
      const run = vi.fn(async (_params: SubagentRunParams) => ({ runId: "callback-run" }));
      const service = createGatewaySessionInputDeliveryService({
        store: createSessionInputQueueStore(db),
        logger: { warn: vi.fn() },
        subagent: {
          waitForRun: vi.fn(async () => ({ status: "ok" as const })),
        },
        runFromStoredAuthority: (params) => run(params),
      });
      await service.deliver({ sessionKey: "agent:main:main", idempotencyKey: "entry-1", input });
      service.start();
      await service.drainNow();
      await service.waitForIdle();
      service.stop();
      expect(run).toHaveBeenCalledOnce();
      return run.mock.calls[0]?.[0];
    };

    const callback = await runFor({ kind: "system", type: "timer-callback", text: "Check the leads.", origin: "hook" });
    expect(callback?.inputProvenance).toEqual({
      kind: "internal_system",
      sourceTool: "timer-callback",
      origin: "hook",
    });
    const other = await runFor({
      kind: "system",
      type: "tool-call-recovery",
      text: "Recover the malformed tool call.",
    });
    expect(other?.inputProvenance).toBeUndefined();
    // The review of lane G (eddd3a0a5b), G3: an entry reporting on scheduled work (a harness's start relay) carries
    // its jobs onto the turn it starts, with no origin of its own, so that turn continues the session's last.
    const report = await runFor({
      kind: "system",
      type: "acp-progress",
      text: "claude run completed.",
      scheduledJobs: ["job-w"],
    });
    expect(report?.inputProvenance).toEqual({
      kind: "internal_system",
      sourceTool: "acp-progress",
      scheduledJobs: ["job-w"],
    });
  });

  it("reconciles aliases against the canonical queued chat and scopes missing results", async () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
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
    migratePlayerOneDb(db);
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
    migratePlayerOneDb(db);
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
    migratePlayerOneDb(db);
    const run = vi.fn(async (_params: SubagentRunParams) => ({ runId: "model-run" }));
    const storedAuthorization = vi.fn(
      async (params: SubagentRunParams, _runAuthority?: "owner", modelOverrideAuthorized?: true) => {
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

  describe("a composer row's pool stamp (poolOverrideAuthorized)", () => {
    const OWNER_STEER = { kind: "external_user" as const, sourceChannel: "webchat", origin: "operator" as const };

    function setUp() {
      const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
      databases.push(db);
      migratePlayerOneDb(db);
      const runs: Array<{
        params: SubagentRunParams;
        poolOverrideAuthorized: unknown;
        operatorQueuedMessage: unknown;
        argCount: number;
      }> = [];
      const service = createGatewaySessionInputDeliveryService({
        store: createSessionInputQueueStore(db),
        logger: { warn: vi.fn() },
        subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
        runFromStoredAuthority: async (...args: unknown[]) => {
          const params = args[0] as SubagentRunParams;
          runs.push({
            params,
            poolOverrideAuthorized: args[6],
            operatorQueuedMessage: args[7],
            argCount: args.length,
          });
          return { runId: params.idempotencyKey ?? "run" };
        },
      });
      return { db, runs, service };
    }

    function queueVoiceNote(
      service: ReturnType<typeof setUp>["service"],
      key: string,
      stamp: { poolOverrideAuthorized?: true; steerProvenance?: typeof OWNER_STEER; operatorConnection?: true },
    ) {
      return service.enqueueComposerMessage({
        delivery: {
          sessionKey: "agent:main:main",
          idempotencyKey: key,
          input: {
            kind: "user",
            text: "Voice transcript",
            sessionOverrides: { poolId: "g1", poolCoversChildren: true },
          },
        },
        steerMode: "defer",
        ...stamp,
      });
    }

    async function drain(service: ReturnType<typeof setUp>["service"]) {
      service.start();
      await service.drainNow();
      await service.waitForIdle();
      service.stop();
    }

    it("a stamped row's dispatch is told its pool may apply", async () => {
      const { runs, service } = setUp();
      expect(
        queueVoiceNote(service, "voice:pool", { poolOverrideAuthorized: true, steerProvenance: OWNER_STEER }).status,
      ).toBe("queued");
      await drain(service);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.params.sessionOverrides).toEqual({ poolId: "g1", poolCoversChildren: true });
      expect(runs[0]?.poolOverrideAuthorized).toBe(true);
    });

    it("an unstamped row's dispatch is called exactly as before, with no pool permission", async () => {
      const { runs, service } = setUp();
      queueVoiceNote(service, "voice:unstamped", { steerProvenance: OWNER_STEER });
      await drain(service);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.poolOverrideAuthorized).toBeUndefined();
      expect(runs[0]?.argCount).toBe(6);
    });

    it("a row the operator's own connection wrote is told so, with no pool permission", async () => {
      const { runs, service } = setUp();
      queueVoiceNote(service, "voice:operator", { steerProvenance: OWNER_STEER, operatorConnection: true });
      await drain(service);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.poolOverrideAuthorized).toBeUndefined();
      expect(runs[0]?.operatorQueuedMessage).toBe(true);
    });

    it("that mark without the owner's steer stamp is not trusted: the row never runs with it", async () => {
      const { runs, service } = setUp();
      queueVoiceNote(service, "voice:marked", { operatorConnection: true });
      await drain(service);
      expect(runs.filter((run) => run.operatorQueuedMessage === true)).toHaveLength(0);
    });

    it("a stamp without the owner connection's steer stamp is not trusted: the row never runs with it", async () => {
      const { runs, service } = setUp();
      queueVoiceNote(service, "voice:forged", { poolOverrideAuthorized: true });
      await drain(service);
      expect(runs.filter((run) => run.poolOverrideAuthorized === true)).toHaveLength(0);
    });
  });
});
