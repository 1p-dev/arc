import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { wireComposerQueueEvents } from "../../agents/session-input/composer-queue-events.js";
import { createSessionInputDeliveryService } from "../../agents/session-input/service.js";
import { createSessionInputQueueStore } from "../../agents/session-input/store.js";
import type { QueueSnapshot } from "../../agents/session-input/types.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import {
  clearGatewayComposerQueueService,
  setGatewayComposerQueueService,
  type GatewayComposerQueueService,
} from "../composer-queue-runtime.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "../method-scopes.js";

const mocks = vi.hoisted(() => ({
  db: null as DatabaseSync | null,
  loadSessionEntry: vi.fn(),
  ensureAppendableSession: vi.fn(),
  isEmbeddedPiRunActive: vi.fn(),
}));

vi.mock("../../player-one-db/database.js", () => ({
  getPlayerOneDb: () => {
    if (!mocks.db) {
      throw new Error("test db not initialized");
    }
    return mocks.db;
  },
}));

vi.mock("../../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => ({}),
  };
});

vi.mock("../session-utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../session-utils.js")>();
  return {
    ...actual,
    loadSessionEntry: (key: string) => mocks.loadSessionEntry(key),
  };
});

vi.mock("../../sessions/chat-attachment-manifest.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../sessions/chat-attachment-manifest.js")>();
  return {
    ...actual,
    ensureAppendableSession: (...args: unknown[]) => mocks.ensureAppendableSession(...args),
  };
});

vi.mock("../../agents/pi-embedded-runner/runs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/pi-embedded-runner/runs.js")>();
  return {
    ...actual,
    isEmbeddedPiRunActive: (sessionId: string) => mocks.isEmbeddedPiRunActive(sessionId),
  };
});

vi.mock("../../a2a/conversation/admission.js", () => ({
  isA2aHostedChat: () => false,
}));

vi.mock("../../a2a/conversation/cancel.js", () => ({
  cancelA2aDirectChatTurns: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./reserved-engram-session.js", () => ({
  rejectReservedEngramSessionMutation: () => false,
}));

import { agentHandlers } from "./agent.js";
import { chatHandlers } from "./chat.js";

describe("chat.abort composer pause, agent idle-race fallback, and chat.queue push wiring", () => {
  let db: DatabaseSync;
  let service: ReturnType<typeof createSessionInputDeliveryService>;
  const sessionKey = "agent:main:webchat:abort-race";

  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    mocks.db = db;
    mocks.isEmbeddedPiRunActive.mockReset().mockReturnValue(false);
    mocks.loadSessionEntry.mockReset().mockImplementation((key: string) => ({
      cfg: {},
      canonicalKey: key.trim(),
      storePath: "/tmp/test-sessions.json",
      entry: { sessionId: "session-abort-race" },
    }));
    mocks.ensureAppendableSession.mockReset().mockResolvedValue({
      agentId: "main",
      sessionId: "session-abort-race",
      filePath: "/tmp/nonexistent-abort-race.jsonl",
      created: false,
      playerOneSessionVersion: 4,
    });

    const store = createSessionInputQueueStore(db);
    service = createSessionInputDeliveryService({
      store,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      hasPersisted: () => false,
      trySteer: () => false,
      runTurn: async () => {},
      appendFailureNotice: async () => {},
    });
    const adapter: GatewayComposerQueueService = {
      getComposerQueueSnapshot: (key) => service.getComposerQueueSnapshot(key),
      enqueueComposerMessage: (p) => service.enqueueComposerMessage(p),
      upsertComposerSessionSettings: (p) => service.upsertComposerSessionSettings(p),
      editComposerItem: (p) => service.editComposerItem(p),
      removeComposerItem: async (p) => service.removeComposerItem(p),
      clearComposerQueue: (p) => service.clearComposerQueue(p),
      pauseComposerQueue: (p) => service.pauseComposerQueue(p),
      resumeComposerQueue: (p) => service.resumeComposerQueue(p),
      reorderComposerQueue: (p) => service.reorderComposerQueue(p),
      notifySessionTurnEnded: (key) => service.notifySessionTurnEnded(key),
    };
    setGatewayComposerQueueService(adapter);
  });

  afterEach(() => {
    service.stop();
    clearGatewayComposerQueueService();
    mocks.db = null;
    db.close();
  });

  it("chat.abort pauses composer queue, broadcasts chat.queue to session subscribers, and leaves internal rows unpaused", async () => {
    const broadcasts: Array<{ event: string; payload: unknown; connIds: string[] }> = [];
    const unsub = wireComposerQueueEvents({
      subscribersOf: (key) => (key === sessionKey ? new Set(["conn-1", "conn-2"]) : new Set()),
      broadcastToConnIds: (event, payload, connIds) => {
        broadcasts.push({ event, payload, connIds: [...connIds] });
      },
    });
    try {
      service.enqueueComposerMessage({
        delivery: {
          sessionKey,
          idempotencyKey: "composer-waiting",
          input: { kind: "user", text: "Wait for me" },
          steerMode: "defer",
        },
        steerMode: "defer",
      });
      service.deliver({
        sessionKey,
        idempotencyKey: "teammate:internal-1",
        input: {
          kind: "user",
          text: "Internal row",
          inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:lead:main" },
        },
        steerMode: "defer",
      });

      const respond = vi.fn();
      await chatHandlers["chat.abort"]({
        req: { id: "abort-1", type: "req", method: "chat.abort", params: { sessionKey } },
        params: { sessionKey },
        client: {
          connId: "conn-1",
          connect: { role: "operator", scopes: [READ_SCOPE, WRITE_SCOPE], device: { id: "dev-1" } },
        } as never,
        isWebchatConnect: () => true,
        respond,
        context: {
          chatAbortControllers: new Map(),
          chatAbortedRuns: new Map(),
          chatRunBuffers: new Map(),
          chatDeltaSentAt: new Map(),
          chatDeltaLastBroadcastLen: new Map(),
          broadcast: vi.fn(),
          nodeSendToSession: vi.fn(),
          logGateway: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
        } as never,
      });

      expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true }));
      const snap = service.getComposerQueueSnapshot(sessionKey);
      expect(snap.paused).toBe(true);
      expect(snap.pauseReason).toBe("user");
      expect(snap.items.map((i) => i.idempotencyKey)).toEqual(["composer-waiting"]);
      expect(snap.items[0]?.state).toBe("paused");

      // Broadcast went to both subscribed connections.
      const lastBroadcast = broadcasts.at(-1);
      expect(lastBroadcast?.event).toBe("chat.queue");
      expect(lastBroadcast?.connIds).toEqual(["conn-1", "conn-2"]);
      expect((lastBroadcast?.payload as QueueSnapshot | undefined)?.paused).toBe(true);

      // Internal non-composer row can still be claimed while composer queue is paused!
      const store = createSessionInputQueueStore(db);
      const claimed = store.claimReadyHeads({ owner: "test-worker", now: Date.now(), leaseMs: 30_000, limit: 5 });
      expect(claimed.map((c) => c.idempotencyKey)).toEqual(["teammate:internal-1"]);
    } finally {
      unsub();
    }
  });

  it("idle webchat agent send falls back to composer queue and emits chat.queue when racing an active run", async () => {
    mocks.isEmbeddedPiRunActive.mockReturnValue(true);
    const broadcasts: QueueSnapshot[] = [];
    const unsub = wireComposerQueueEvents({
      subscribersOf: (key) => (key === sessionKey ? new Set(["conn-1"]) : new Set()),
      broadcastToConnIds: (_event, payload) => {
        broadcasts.push(payload as QueueSnapshot);
      },
    });
    try {
      const respond = vi.fn();
      await agentHandlers.agent({
        req: {
          id: "agent-race-1",
          type: "req",
          method: "agent",
          params: {
            sessionKey,
            message: "Sent while another device started a turn",
            idempotencyKey: "race-msg-1",
          },
        },
        params: {
          sessionKey,
          message: "Sent while another device started a turn",
          idempotencyKey: "race-msg-1",
        },
        client: {
          connId: "conn-1",
          connect: {
            role: "operator",
            scopes: [READ_SCOPE, WRITE_SCOPE],
            device: { id: "dev-1" },
            client: { id: "webchat", mode: "webchat" },
          },
        } as never,
        isWebchatConnect: () => true,
        respond,
        context: {
          chatAbortControllers: new Map(),
          dedupe: new Map(),
          registerToolEventRecipient: vi.fn(),
          logGateway: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
        } as never,
      });

      expect(respond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({
          runId: "race-msg-1",
          status: "queued",
          queue: expect.objectContaining({
            sessionKey,
            items: [
              expect.objectContaining({
                idempotencyKey: "race-msg-1",
                text: "Sent while another device started a turn",
              }),
            ],
          }),
        }),
        undefined,
        { runId: "race-msg-1" },
      );
      expect(broadcasts).toHaveLength(1);
      expect(broadcasts[0]?.items.map((i) => i.idempotencyKey)).toEqual(["race-msg-1"]);
    } finally {
      unsub();
    }
  });

  describe("a first message with a pool picked that loses the idle race", () => {
    async function raceSend(idempotencyKey: string, scopes: string[]) {
      mocks.isEmbeddedPiRunActive.mockReturnValue(true);
      const respond = vi.fn();
      const params = {
        sessionKey,
        message: "Start this chat on G1",
        idempotencyKey,
        sessionOverrides: { poolId: "g1", poolCoversChildren: true },
      };
      await agentHandlers.agent({
        req: { id: `agent-${idempotencyKey}`, type: "req", method: "agent", params },
        params,
        client: {
          connId: "conn-1",
          connect: {
            role: "operator",
            scopes,
            device: { id: "dev-1" },
            client: { id: "webchat", mode: "webchat" },
          },
        } as never,
        isWebchatConnect: () => true,
        respond,
        context: {
          chatAbortControllers: new Map(),
          dedupe: new Map(),
          registerToolEventRecipient: vi.fn(),
          logGateway: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
        } as never,
      });
      return respond;
    }

    function storedRow(idempotencyKey: string): Record<string, unknown> | undefined {
      const row = db
        .prepare("SELECT payload_json FROM session_input_queue WHERE idempotency_key = ?")
        .get(idempotencyKey) as { payload_json: string } | undefined;
      return row ? (JSON.parse(row.payload_json) as Record<string, unknown>) : undefined;
    }

    it("the operator's own connection: queued with its pool, stamped as the owner's pick", async () => {
      const respond = await raceSend("race-pool-owner", [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE]);
      expect(respond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ runId: "race-pool-owner", status: "queued" }),
        undefined,
        { runId: "race-pool-owner" },
      );
      expect(storedRow("race-pool-owner")).toMatchObject({
        poolOverrideAuthorized: true,
        steerMode: "defer",
        input: { sessionOverrides: { poolId: "g1", poolCoversChildren: true } },
      });
    });

    it("a write-only connection: refused, nothing queued", async () => {
      const respond = await raceSend("race-pool-writer", [READ_SCOPE, WRITE_SCOPE]);
      expect(respond).toHaveBeenCalledWith(false, undefined, expect.objectContaining({ message: expect.any(String) }));
      expect(storedRow("race-pool-writer")).toBeUndefined();
    });
  });

  it("software-caller chat.abort does not pause the operator's composer queue", async () => {
    service.enqueueComposerMessage({
      delivery: {
        sessionKey,
        idempotencyKey: "operator-queued-1",
        input: { kind: "user", text: "Operator follow-up" },
        steerMode: "defer",
      },
      steerMode: "defer",
    });

    const respond = vi.fn();
    await chatHandlers["chat.abort"]({
      req: { id: "abort-sw-1", type: "req", method: "chat.abort", params: { sessionKey } },
      params: { sessionKey },
      client: {
        connId: "conn-sw",
        connect: { role: "operator", scopes: [READ_SCOPE, WRITE_SCOPE] },
        internal: {
          platformCaller: {
            kind: "software",
            actor: "app-bot",
            tier: "write",
          },
        },
      } as never,
      isWebchatConnect: () => false,
      respond,
      context: {
        chatAbortControllers: new Map(),
        chatAbortedRuns: new Map(),
        chatRunBuffers: new Map(),
        chatDeltaSentAt: new Map(),
        chatDeltaLastBroadcastLen: new Map(),
        broadcast: vi.fn(),
        nodeSendToSession: vi.fn(),
        logGateway: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
      } as never,
    });

    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true }));
    const snap = service.getComposerQueueSnapshot(sessionKey);
    expect(snap.paused).toBe(false);
    expect(snap.pauseReason).toBeNull();
    expect(snap.items[0]?.state).toBe("queued");
  });
});
