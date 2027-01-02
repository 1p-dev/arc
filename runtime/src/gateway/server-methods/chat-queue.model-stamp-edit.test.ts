/**
 * An edit of a queued message keeps its model-override stamp (`modelOverrideAuthorized`) only when the editor could
 * have queued that override itself (`canClientAuthorizeModelOverride`, the stamp's mint rule at `chat.queue.enqueue`).
 * Otherwise the stamp is cleared and the model ask stays on the row unstamped, so its dispatch refuses the override
 * rather than run it on authority the editor never had.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionInputDeliveryService } from "../../agents/session-input/service.js";
import { createSessionInputQueueStore } from "../../agents/session-input/store.js";
import { type StoredSessionInputPayload } from "../../agents/session-input/types.js";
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
}));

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
    canonicalKey: key.trim(),
    storePath: "/tmp/test-sessions.json",
    entry: { sessionId: "session-pool-override", ownerAuthority: true },
  }),
}));

vi.mock("../../sessions/chat-attachment-manifest.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/chat-attachment-manifest.js")>()),
  ensureAppendableSession: async () => ({
    agentId: "main",
    sessionId: "session-pool-override",
    filePath: "/tmp/nonexistent-transcript.jsonl",
    created: false,
    playerOneSessionVersion: 4,
  }),
  requireChatAttachmentRefsAccess: async () => undefined,
}));

vi.mock("../../a2a/conversation/admission.js", () => ({
  isA2aHostedChat: () => mocks.hostedChat,
}));

vi.mock("./chat.js", () => ({
  abortSessionRunsForComposerStop: vi.fn(),
}));

vi.mock("./reserved-engram-session.js", () => ({
  rejectReservedEngramSessionMutation: () => false,
}));

import { chatQueueHandlers } from "./chat-queue.js";

const SESSION_KEY = "agent:main:aa:fa8e64f9-0000-4000-8000-000000000003";

const OUTSIDE_APP = { source: "workspace", name: "org-map", scopeProjectId: "p-1", credential: "cred-1" };
const OWNER_APP = { ...OUTSIDE_APP, name: "my-app", credential: "cred-2", mintedByOwner: true };

/** The operator's browser: the dashboard's own connection, admin-scoped at connect. */
function browserClient(scopes: string[] = [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE], internal?: Record<string, unknown>) {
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

/** The operator's other tab: another admin-scoped browser connection on another device. */
function otherTabClient() {
  return {
    connId: "conn-browser-2",
    connect: {
      role: "operator",
      scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
      device: { id: "device-browser-2" },
      client: { id: "player-one-control-ui", mode: "webchat" },
    },
  } as never;
}

async function call(method: "chat.queue.enqueue" | "chat.queue.edit", params: Record<string, unknown>, client: never) {
  const respond = vi.fn();
  const full = { sessionKey: SESSION_KEY, ...params };
  await chatQueueHandlers[method]({
    req: { id: `req-${method}`, type: "req", method, params: full },
    params: full,
    client,
    isWebchatConnect: () => true,
    respond,
    context: { chatAbortControllers: new Map(), dedupe: new Map() } as never,
  });
  const [ok, payload, error] = respond.mock.calls[0] ?? [];
  return { ok: ok as boolean, payload: payload as Record<string, unknown> | undefined, error };
}

function queuedRow(idempotencyKey: string): StoredSessionInputPayload | undefined {
  const row = mocks
    .db!.prepare("SELECT payload_json FROM session_input_queue WHERE idempotency_key = ?")
    .get(idempotencyKey) as { payload_json: string } | undefined;
  return row ? (JSON.parse(row.payload_json) as StoredSessionInputPayload) : undefined;
}

function storedPayload(idempotencyKey: string): StoredSessionInputPayload {
  const payload = queuedRow(idempotencyKey);
  if (!payload) {
    throw new Error(`no queued row for ${idempotencyKey}`);
  }
  return payload;
}

function errorMessage(error: unknown): string | undefined {
  return error && typeof error === "object" ? (error as { message?: string }).message : undefined;
}

const MODEL_PICK = { model: "openai/gpt-5.2" };

async function enqueueWithModel(idempotencyKey: string, client: never) {
  return call(
    "chat.queue.enqueue",
    { kind: "message", idempotencyKey, text: "first words", sessionOverrides: { ...MODEL_PICK } },
    client,
  );
}

describe("an edit keeps a queued message's model stamp only for an editor that could mint it", () => {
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
    const adapter = {
      enqueueComposerMessage: (p) => service.enqueueComposerMessage(p),
      getComposerQueueSnapshot: (key) => service.getComposerQueueSnapshot(key),
      editComposerItem: (p) => service.editComposerItem(p),
    } as Partial<GatewayComposerQueueService> as GatewayComposerQueueService;
    setGatewayComposerQueueService(adapter);
  });

  afterEach(() => {
    clearGatewayComposerQueueService();
    mocks.db?.close();
    mocks.db = null;
  });

  it("the operator's other tab edits the row: the stamp stays", async () => {
    expect((await enqueueWithModel("m-tab", browserClient())).ok).toBe(true);
    expect(storedPayload("m-tab").modelOverrideAuthorized).toBe(true);
    expect((await call("chat.queue.edit", { idempotencyKey: "m-tab", text: "corrected" }, otherTabClient())).ok).toBe(
      true,
    );
    const payload = storedPayload("m-tab");
    expect(payload.modelOverrideAuthorized).toBe(true);
    expect(payload.input.kind === "user" && payload.input.text).toBe("corrected");
  });

  it("the operator's own app edits the row: the stamp stays, since its admin scope could queue the override", async () => {
    expect((await enqueueWithModel("m-app", browserClient())).ok).toBe(true);
    expect(
      (
        await call(
          "chat.queue.edit",
          { idempotencyKey: "m-app", text: "tidied" },
          browserClient(undefined, { app: OWNER_APP }),
        )
      ).ok,
    ).toBe(true);
    expect(storedPayload("m-app").modelOverrideAuthorized).toBe(true);
  });

  it("a same-kind editor that could not mint it edits the row: the stamp is cleared, the model ask stays", async () => {
    // Queued by a write-scoped internal runtime connection allowed model overrides (`internal.allowModelOverride`),
    // then edited by a same-kind internal runtime connection without `allowModelOverride` (same stated provenance,
    // no owner steer stamp).
    const minter = browserClient([READ_SCOPE, WRITE_SCOPE], { syntheticOperator: true, allowModelOverride: true });
    expect((await enqueueWithModel("m-writer", minter)).ok).toBe(true);
    expect(storedPayload("m-writer").modelOverrideAuthorized).toBe(true);
    expect(
      (
        await call(
          "chat.queue.edit",
          { idempotencyKey: "m-writer", text: "rewritten" },
          browserClient([READ_SCOPE, WRITE_SCOPE], { syntheticOperator: true }),
        )
      ).ok,
    ).toBe(true);
    const payload = storedPayload("m-writer");
    expect(payload.modelOverrideAuthorized).toBeUndefined();
    expect(payload.input.kind === "user" && payload.input.sessionOverrides).toEqual(MODEL_PICK);
  });

  it("a write-only connection cannot queue a model override at all", async () => {
    const result = await enqueueWithModel("m-refused", browserClient([READ_SCOPE, WRITE_SCOPE]));
    expect(result.ok).toBe(false);
    expect(errorMessage(result.error)).toBe("model override is not authorized for this caller");
    expect(queuedRow("m-refused")).toBeUndefined();
  });
});
