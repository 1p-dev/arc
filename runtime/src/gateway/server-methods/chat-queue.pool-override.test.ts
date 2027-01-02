/**
 * A new chat's first message carries the account pool the operator picked, whichever door it goes through. A voice
 * note goes through the composer queue (`chat.queue.enqueue`), and a text send that loses the idle race falls back to
 * it too, so the queue takes the pick as the `agent` RPC does: only from the owner's own connection (the
 * `composerSteerProvenance` bar, no runtime-internal client), stamped on the row as `poolOverrideAuthorized`. Anyone
 * else's pool is refused, and an edit by anyone but that kind of connection clears the stamp.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionInputDeliveryService } from "../../agents/session-input/service.js";
import { createSessionInputQueueStore } from "../../agents/session-input/store.js";
import {
  hasTrustedPoolOverrideAuthorization,
  type StoredSessionInputPayload,
} from "../../agents/session-input/types.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import {
  clearGatewayComposerQueueService,
  setGatewayComposerQueueService,
  type GatewayComposerQueueService,
} from "../composer-queue-runtime.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "../method-scopes.js";
import { parseChatSessionOverrides } from "./chat-append/session-overrides.js";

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

const SESSION_KEY = "agent:main:aa:fa8e64f9-0000-4000-8000-000000000002";

/** What the microphone recorder sends as a new chat's first message (`AgentRuntimeProvider` voice path). */
const VOICE_NOTE = {
  workspaceId: "ws-1",
  path: "uploads/voice-1.webm",
  fileName: "voice-1.webm",
  mimeType: "audio/webm",
  size: 2048,
  origin: "voice-recorder",
};

/** The picker's drained draft for a brand-new chat with a pool picked (`ChatModelContext.selectPool`). */
const POOL_PICK = { poolId: "g1", poolCoversChildren: true };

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

/** A plugin route's runtime client (`plugins-http.ts`): admin scope, the runtime's backend id, no `internal`. */
function backendClient() {
  return {
    connect: {
      role: "operator",
      scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
      client: { id: "gateway-client", mode: "backend", version: "internal", platform: "node" },
    },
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

async function enqueueVoiceNote(idempotencyKey: string, client: never = browserClient()) {
  return call(
    "chat.queue.enqueue",
    { kind: "message", idempotencyKey, text: "", attachments: [VOICE_NOTE], sessionOverrides: { ...POOL_PICK } },
    client,
  );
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

describe("a pool picked for a new chat rides a queued first message", () => {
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

  it("the operator's voice note with a pool picked is queued, its pool stamped as the owner's, for its own turn", async () => {
    const result = await enqueueVoiceNote("voice-pool");
    expect(result.ok).toBe(true);
    const payload = storedPayload("voice-pool");
    expect(payload.input.kind === "user" && payload.input.sessionOverrides).toEqual(POOL_PICK);
    expect(payload.input.kind === "user" && payload.input.attachments).toHaveLength(1);
    expect(payload.poolOverrideAuthorized).toBe(true);
    // A stored authority applies only to a turn the row starts.
    expect(payload.steerMode).toBe("defer");
    expect(hasTrustedPoolOverrideAuthorization(payload)).toBe(true);
    expect(payload.modelOverrideAuthorized).toBeUndefined();
  });

  it("clearing the pick (null) is the owner's pick too, and is stamped the same way", async () => {
    const result = await call(
      "chat.queue.enqueue",
      { kind: "message", idempotencyKey: "clear-pool", text: "hello", sessionOverrides: { poolId: null } },
      browserClient(),
    );
    expect(result.ok).toBe(true);
    expect(storedPayload("clear-pool").poolOverrideAuthorized).toBe(true);
  });

  it("a message with no pool gets no pool stamp", async () => {
    const result = await call(
      "chat.queue.enqueue",
      { kind: "message", idempotencyKey: "no-pool", text: "hello", sessionOverrides: { thinkingLevel: "high" } },
      browserClient(),
    );
    expect(result.ok).toBe(true);
    expect(storedPayload("no-pool").poolOverrideAuthorized).toBeUndefined();
  });

  const refusedCallers: Array<[string, () => never]> = [
    ["a write-only connection", () => browserClient([READ_SCOPE, WRITE_SCOPE])],
    // The loopback tool client and a plugin route's client: admin scope, but runtime-internal.
    ["an admin-scoped runtime-internal client", () => browserClient(undefined, { allowMessageOrigin: true })],
    ["a client allowed model overrides", () => browserClient(undefined, { allowModelOverride: true })],
    ["the queue's own dispatch flag on a connection", () => browserClient(undefined, { allowPoolOverride: true })],
    [
      "a harness's API key",
      () => browserClient([WRITE_SCOPE], { apiKeyCaller: { keyId: "k-1", displayName: "agy-pc" } }),
    ],
    ["an app that is not the owner", () => browserClient(undefined, { app: OUTSIDE_APP })],
    ["the operator's own app", () => browserClient(undefined, { app: OWNER_APP })],
    ["a phone on a platform token", () => browserClient(undefined, { platformToken: true })],
    // A plugin route's client and `callGateway`'s: admin scope, no internal mark, but a runtime backend by connect.
    ["an admin-scoped runtime backend client with no internal mark", () => backendClient()],
  ];
  for (const [name, client] of refusedCallers) {
    it(`${name} cannot queue a pool: refused, nothing queued`, async () => {
      const result = await enqueueVoiceNote("refused-pool", client());
      expect(result.ok).toBe(false);
      expect(errorMessage(result.error)).toBe("account pool overrides are not authorized for this caller");
      expect(queuedRow("refused-pool")).toBeUndefined();
    });
  }

  it("a hosted chat's owner row carries no steer stamp, so it cannot carry a pool either", async () => {
    mocks.hostedChat = true;
    const result = await enqueueVoiceNote("hosted-pool");
    expect(result.ok).toBe(false);
    expect(queuedRow("hosted-pool")).toBeUndefined();
  });

  it("a stamp the client sends is refused at the schema", async () => {
    const result = await call(
      "chat.queue.enqueue",
      { kind: "message", idempotencyKey: "forged", text: "hi", poolOverrideAuthorized: true },
      browserClient([READ_SCOPE, WRITE_SCOPE]),
    );
    expect(result.ok).toBe(false);
    expect(queuedRow("forged")).toBeUndefined();
  });

  it("a bad poolCoversChildren is refused", async () => {
    const result = await call(
      "chat.queue.enqueue",
      {
        kind: "message",
        idempotencyKey: "bad-covers",
        text: "hi",
        sessionOverrides: { poolId: "g1", poolCoversChildren: "yes" },
      },
      browserClient(),
    );
    expect(result.ok).toBe(false);
    expect(queuedRow("bad-covers")).toBeUndefined();
  });

  describe("an edit keeps the pool stamp only for the owner's own connection", () => {
    it("the operator's other tab edits the row: the stamp stays", async () => {
      expect((await enqueueVoiceNote("ed-tab")).ok).toBe(true);
      expect((await call("chat.queue.edit", { idempotencyKey: "ed-tab", text: "and this" }, otherTabClient())).ok).toBe(
        true,
      );
      const payload = storedPayload("ed-tab");
      expect(payload.poolOverrideAuthorized).toBe(true);
      expect(hasTrustedPoolOverrideAuthorization(payload)).toBe(true);
    });

    it("the operator's own app edits the row: the stamp is cleared and the pool stays asked, unstamped", async () => {
      expect((await enqueueVoiceNote("ed-app")).ok).toBe(true);
      const edited = await call(
        "chat.queue.edit",
        { idempotencyKey: "ed-app", text: "tidied by my app" },
        browserClient(undefined, { app: OWNER_APP }),
      );
      expect(edited.ok).toBe(true);
      const payload = storedPayload("ed-app");
      expect(payload.poolOverrideAuthorized).toBeUndefined();
      // The ask stays on the row: the dispatch refuses it unstamped rather than run the turn on another payer.
      expect(payload.input.kind === "user" && payload.input.sessionOverrides).toEqual(POOL_PICK);
    });

    it("an admin runtime backend client edits the row: the stamp is cleared, the pool ask stays unstamped", async () => {
      // It meets the owner steer bar (admin scope, no internal mark) but not the pool mint's (`pool-override-caller.ts`).
      expect((await enqueueVoiceNote("ed-backend")).ok).toBe(true);
      expect(
        (await call("chat.queue.edit", { idempotencyKey: "ed-backend", text: "plugin text" }, backendClient())).ok,
      ).toBe(true);
      const payload = storedPayload("ed-backend");
      expect(payload.poolOverrideAuthorized).toBeUndefined();
      expect(payload.input.kind === "user" && payload.input.sessionOverrides).toEqual(POOL_PICK);
    });

    for (const [name, client] of [
      ["a write-only connection", () => browserClient([READ_SCOPE, WRITE_SCOPE])],
      ["an app that is not the owner", () => browserClient(undefined, { app: OUTSIDE_APP })],
    ] as Array<[string, () => never]>) {
      it(`${name} cannot edit the stamped row at all`, async () => {
        expect((await enqueueVoiceNote("ed-refused")).ok).toBe(true);
        const before = storedPayload("ed-refused");
        expect((await call("chat.queue.edit", { idempotencyKey: "ed-refused", text: "rewritten" }, client())).ok).toBe(
          false,
        );
        expect(storedPayload("ed-refused")).toEqual(before);
      });
    }
  });
});

describe("the pool stamp's durable shape", () => {
  const base = {
    poolOverrideAuthorized: true,
    runDispatchId: "run-1",
    steerMode: "defer",
    input: { kind: "user", text: "", sessionOverrides: { poolId: "g1" } },
    steerProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
  };

  it("holds for a deferred owner message that asks for a pool", () => {
    expect(hasTrustedPoolOverrideAuthorization(base)).toBe(true);
  });

  const broken: Array<[string, Record<string, unknown>]> = [
    ["no owner steer stamp", { steerProvenance: undefined }],
    ["a row that joins a running turn", { steerMode: "interrupt" }],
    ["no run identity", { runDispatchId: undefined }],
    ["no pool asked", { input: { kind: "user", text: "", sessionOverrides: { model: "a/b" } } }],
    ["a system input", { input: { kind: "system", text: "x", sessionOverrides: { poolId: "g1" } } }],
    [
      "an input stating its own provenance",
      {
        input: {
          kind: "user",
          text: "",
          sessionOverrides: { poolId: "g1" },
          inputProvenance: { kind: "external_user", origin: "api" },
        },
      },
    ],
    ["a stamp that is not true", { poolOverrideAuthorized: "true" }],
  ];
  for (const [name, change] of broken) {
    it(`fails for ${name}`, () => {
      expect(hasTrustedPoolOverrideAuthorization({ ...base, ...change })).toBe(false);
    });
  }
});

describe("chat.appendMessage's parse still refuses a pool", () => {
  it("poolId and poolCoversChildren are unsupported without allowPool", () => {
    expect(parseChatSessionOverrides({ poolId: "g1" })).toEqual({
      ok: false,
      message: "sessionOverrides contains an unsupported field: poolId",
    });
    expect(parseChatSessionOverrides({ poolCoversChildren: true })).toEqual({
      ok: false,
      message: "sessionOverrides contains an unsupported field: poolCoversChildren",
    });
    expect(parseChatSessionOverrides({ ...POOL_PICK }, { composerQueue: true })).toEqual({
      ok: true,
      value: POOL_PICK,
    });
  });
});
