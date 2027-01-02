/**
 * `chat.deliveryCancel` removes a waiting composer row by its key only for whoever may remove it from the composer
 * queue itself (`chat.queue.remove`, `composerRowTouchableBy`): the operator, or the kind of connection that queued it.
 * A write-only connection reads every row's key from `chat.queue.list`, so without this it could drop the operator's
 * queued message.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionInputDeliveryService } from "../../agents/session-input/service.js";
import { createSessionInputQueueStore } from "../../agents/session-input/store.js";
import type { CancelSessionInputResult } from "../../agents/session-input/types.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import {
  clearGatewayComposerQueueService,
  setGatewayComposerQueueService,
  type GatewayComposerQueueService,
} from "../composer-queue-runtime.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "../method-scopes.js";

const mocks = vi.hoisted(() => ({
  db: null as DatabaseSync | null,
  hostedChat: false,
  cancel: null as null | ((p: { sessionKey: string; idempotencyKey: string }) => CancelSessionInputResult),
}));

/** The store's spelling of a chat key, as `loadSessionEntry` gives it: lowercased, `main` expanded. */
const canonicalKeyOf = vi.hoisted(() => (key: string) => {
  const trimmed = key.trim().toLowerCase();
  return trimmed === "main" ? "agent:main:main" : trimmed;
});

vi.mock("../../player-one-db/database.js", () => ({
  getPlayerOneDb: () => {
    if (!mocks.db) {
      throw new Error("test db not initialized");
    }
    return mocks.db;
  },
  runPlayerOneDbWrite: <T>(fn: () => T) => Promise.resolve(fn()),
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({}),
}));

vi.mock("../session-utils.js", () => ({
  loadSessionEntry: (key: string) => ({
    cfg: {},
    canonicalKey: canonicalKeyOf(key),
    storePath: "/tmp/test-sessions.json",
    entry: { sessionId: "session-delivery-cancel", ownerAuthority: true },
  }),
}));

vi.mock("../../sessions/chat-attachment-manifest.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/chat-attachment-manifest.js")>()),
  ensureAppendableSession: async () => ({
    agentId: "main",
    sessionId: "session-delivery-cancel",
    filePath: "/tmp/nonexistent-transcript.jsonl",
    created: false,
    playerOneSessionVersion: 4,
  }),
  requireChatAttachmentRefsAccess: async () => undefined,
}));

vi.mock("../../a2a/conversation/admission.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../a2a/conversation/admission.js")>()),
  isA2aHostedChat: () => mocks.hostedChat,
}));

vi.mock("./reserved-engram-session.js", () => ({
  rejectReservedEngramSessionMutation: () => false,
}));

// The cancel itself is the queue service's, as the gateway binds it.
vi.mock("../../plugins/runtime/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../plugins/runtime/index.js")>();
  return {
    ...actual,
    createPluginRuntime: (...args: Parameters<typeof actual.createPluginRuntime>) => {
      const runtime = actual.createPluginRuntime(...args);
      return {
        ...runtime,
        sessionInput: {
          ...runtime.sessionInput,
          // As the gateway binds it (`agents/session-input/gateway.ts`): under the canonical key.
          cancel: async (p: { sessionKey: string; idempotencyKey: string }) =>
            mocks.cancel!({ ...p, sessionKey: canonicalKeyOf(p.sessionKey) }),
        },
      };
    },
  };
});

import { chatAppendHandlers } from "./chat-append.js";
import { chatQueueHandlers } from "./chat-queue.js";

const SESSION_KEY = "agent:main:aa:fa8e64f9-0000-4000-8000-000000000002";

function client(scopes: string[] = [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE], internal?: Record<string, unknown>) {
  return {
    connId: "conn-browser",
    connect: {
      role: "operator",
      scopes,
      device: { id: "device-browser" },
      client: { id: "player-one-control-ui", mode: "webchat" },
    },
    ...(internal ? { internal } : {}),
  } as never;
}

const writer = () => client([READ_SCOPE, WRITE_SCOPE]);

async function enqueue(
  idempotencyKey: string,
  by = client(),
  extra: Record<string, unknown> = { kind: "message", text: "hello" },
  sessionKey = SESSION_KEY,
) {
  const respond = vi.fn();
  const params = { sessionKey, idempotencyKey, ...extra };
  await chatQueueHandlers["chat.queue.enqueue"]({
    req: { id: "req-enqueue", type: "req", method: "chat.queue.enqueue", params },
    params,
    client: by,
    isWebchatConnect: () => true,
    respond,
    context: { chatAbortControllers: new Map(), dedupe: new Map() } as never,
  });
  expect(respond.mock.calls[0]?.[0]).toBe(true);
}

async function cancel(idempotencyKey: string, by = client(), sessionKey = SESSION_KEY) {
  const respond = vi.fn();
  const params = { sessionKey, idempotencyKey };
  await chatAppendHandlers["chat.deliveryCancel"]({
    req: { id: "req-cancel", type: "req", method: "chat.deliveryCancel", params },
    params,
    client: by,
    isWebchatConnect: () => true,
    respond,
    context: { chatAbortControllers: new Map(), dedupe: new Map() } as never,
  });
  const [ok, payload] = respond.mock.calls[0] ?? [];
  return { ok: ok as boolean, payload: payload as Record<string, unknown> | undefined };
}

function queuedKeys(): string[] {
  const rows = mocks
    .db!.prepare("SELECT idempotency_key FROM session_input_queue WHERE composer_item = 1 ORDER BY rowid")
    .all() as Array<{ idempotency_key: string }>;
  return rows.map((row) => row.idempotency_key);
}

const serviceRef: { current: ReturnType<typeof createSessionInputDeliveryService> | null } = { current: null };

describe("chat.deliveryCancel holds a composer row to the composer queue's author rule", () => {
  beforeEach(() => {
    mocks.db = new DatabaseSync(":memory:");
    migratePlayerOneDb(mocks.db);
    mocks.hostedChat = false;
    const service = createSessionInputDeliveryService({
      store: createSessionInputQueueStore(mocks.db),
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      hasPersisted: () => false,
      trySteer: () => false,
      runTurn: async () => {},
      appendFailureNotice: async () => {},
    });
    mocks.cancel = (p) => service.cancel(p);
    serviceRef.current = service;
    setGatewayComposerQueueService({
      enqueueComposerMessage: (p) => service.enqueueComposerMessage(p),
      upsertComposerSessionSettings: (p) => service.upsertComposerSessionSettings(p),
      getComposerQueueSnapshot: (key) => service.getComposerQueueSnapshot(key),
    } as Partial<GatewayComposerQueueService> as GatewayComposerQueueService);
  });

  afterEach(() => {
    clearGatewayComposerQueueService();
    mocks.db?.close();
    mocks.db = null;
    mocks.cancel = null;
  });

  it("a write-only connection cannot cancel the operator's queued message, and the row stays", async () => {
    await enqueue("op-row");
    const result = await cancel("op-row", writer());
    expect(result.ok).toBe(false);
    expect(result.payload?.error).toBe("not_author");
    expect(queuedKeys()).toEqual(["op-row"]);
  });

  it("an app that is not the owner cannot cancel the operator's queued message", async () => {
    const app = { source: "workspace", name: "org-map", scopeProjectId: "p-1", credential: "cred-1" };
    await enqueue("op-row");
    const result = await cancel("op-row", client(undefined, { app }));
    expect(result.ok).toBe(false);
    expect(queuedKeys()).toEqual(["op-row"]);
  });

  it("the operator cancels their own queued message, as before", async () => {
    await enqueue("op-row");
    const result = await cancel("op-row");
    expect(result).toMatchObject({ ok: true, payload: { cancelled: true } });
    expect(queuedKeys()).toEqual([]);
  });

  it("a write-only connection cancels a row it queued itself", async () => {
    await enqueue("w-row", writer());
    const result = await cancel("w-row", writer());
    expect(result).toMatchObject({ ok: true, payload: { cancelled: true } });
    expect(queuedKeys()).toEqual([]);
  });
  for (const [name, spelling] of [
    ["an upper-cased spelling of the key", SESSION_KEY.toUpperCase()],
    ["the `main` alias", "main"],
  ] as const) {
    it(`a write-only connection cannot cancel the operator's row through ${name}`, async () => {
      const key = spelling === "main" ? "agent:main:main" : SESSION_KEY;
      await enqueue("op-row", client(), { kind: "message", text: "hello" }, key);
      const result = await cancel("op-row", writer(), spelling);
      expect(result.ok).toBe(false);
      expect(result.payload?.error).toBe("not_author");
      expect(queuedKeys()).toEqual(["op-row"]);
    });
  }

  it("a write-only connection cannot cancel the operator's queued settings change", async () => {
    await enqueue("set-row", client(), { kind: "session-settings", patch: { thinkingLevel: "low" } });
    const result = await cancel("set-row", writer());
    expect(result.ok).toBe(false);
    expect(result.payload?.error).toBe("not_author");
    expect(queuedKeys()).toEqual(["set-row"]);
  });

  for (const [name, internal] of [
    ["the operator's phone on a platform-token sign-in", { platformToken: { subject: "phone-1" } }],
    ["the loopback CLI", { localHostOperator: true }],
  ] as const) {
    it(`${name} cancels a row it queued itself`, async () => {
      const by = () => client([READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE], internal);
      await enqueue("own-row", by());
      expect(await cancel("own-row", by())).toMatchObject({ ok: true, payload: { cancelled: true } });
      expect(queuedKeys()).toEqual([]);
    });
  }

  it("a session-input row that is not a composer row can be cancelled", async () => {
    const delivered = serviceRef.current!.deliver({
      sessionKey: SESSION_KEY,
      idempotencyKey: "plain-row",
      input: { kind: "user", text: "hello", inlineTextBytes: 5 },
      steerMode: "defer",
    });
    expect(delivered.status).toBe("queued");
    expect(await cancel("plain-row", writer())).toMatchObject({ ok: true, payload: { cancelled: true } });
  });
});
