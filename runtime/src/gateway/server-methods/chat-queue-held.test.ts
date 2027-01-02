import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emitComposerQueueChanged, wireComposerQueueEvents } from "../../agents/session-input/composer-queue-events.js";
import { createSessionInputDeliveryService } from "../../agents/session-input/service.js";
import { createSessionInputQueueStore } from "../../agents/session-input/store.js";
import { getAppCredentialStore, type AppConnectionMark } from "../../apps/app-credential.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import {
  clearGatewayComposerQueueService,
  setGatewayComposerQueueService,
  type GatewayComposerQueueService,
} from "../composer-queue-runtime.js";
import { eventProjectScopeOf } from "../event-project-scope.js";
import { projectScopeOf } from "../method-project-scope.js";
import { ADMIN_SCOPE, READ_SCOPE, resolveRequiredOperatorScopeForMethod, WRITE_SCOPE } from "../method-scopes.js";
import {
  PLATFORM_CALLER_EVENT_POLICY,
  PLATFORM_CALLER_READ_METHOD_POLICY,
  resolvePlatformCallerMethodTier,
} from "../platform-caller.js";
import { createGatewayBroadcaster, EVENT_SCOPE_GUARDS } from "../server-broadcast.js";
import { handleGatewayRequest } from "../server-methods.js";
import type { GatewayWsClient } from "../server/ws-types.js";

const mocks = vi.hoisted(() => ({
  db: null as DatabaseSync | null,
  loadSessionEntry: vi.fn(),
  sessionIndexGet: vi.fn(),
  getSessionProjectIds: vi.fn(),
  listProjects: vi.fn(),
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

vi.mock("../../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => ({}),
  };
});

vi.mock("../session-utils.js", () => ({
  loadSessionEntry: (key: string) => mocks.loadSessionEntry(key),
}));

vi.mock("../../chat-catalog/session-index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../chat-catalog/session-index.js")>();
  return {
    ...actual,
    sessionIndexGet: (key: string) => mocks.sessionIndexGet(key),
  };
});

vi.mock("../../projects/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../projects/store.js")>();
  return {
    ...actual,
    getSessionProjectIds: (keys: readonly string[]) => mocks.getSessionProjectIds(keys),
    listProjects: () => mocks.listProjects(),
  };
});

vi.mock("../../a2a/conversation/admission.js", () => ({
  isA2aHostedChat: () => false,
}));

vi.mock("./reserved-engram-session.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./reserved-engram-session.js")>();
  return {
    ...actual,
    rejectReservedEngramSessionMutation: () => false,
    rejectReservedEngramGatewayMutation: () => false,
  };
});

import { chatQueueHandlers } from "./chat-queue.js";

function makeWsClient(opts: {
  connId: string;
  role?: "operator" | "node";
  scopes?: string[];
  app?: AppConnectionMark;
  platformCaller?: boolean;
}): { client: GatewayWsClient; frames: Array<{ event: string; payload: unknown }> } {
  const frames: Array<{ event: string; payload: unknown }> = [];
  const client = {
    connId: opts.connId,
    connect: {
      role: opts.role ?? "operator",
      scopes: opts.scopes ?? [READ_SCOPE],
      client: { id: opts.app ? "player-one-app" : "player-one-control-ui", mode: opts.app ? "app" : "webchat" },
    },
    socket: {
      bufferedAmount: 0,
      send: (raw: string) => {
        const parsed = JSON.parse(raw) as { type?: string; event?: string; payload?: unknown };
        if (parsed.type === "event" && typeof parsed.event === "string") {
          frames.push({ event: parsed.event, payload: parsed.payload });
        }
      },
    },
    ...(opts.app ? { internal: { app: opts.app } } : {}),
    ...(opts.platformCaller
      ? {
          internal: {
            platformCaller: {
              actor: "product:fold",
              checkMethod: async () => ({ ok: true as const }),
            },
          },
        }
      : {}),
  } as unknown as GatewayWsClient;
  return { client, frames };
}

function mintProjectAppMark(projectId = "proj-1p"): AppConnectionMark {
  const record = getAppCredentialStore().mint({
    ref: { source: "project", projectId, name: "third-party-app" },
    title: "Third party app",
    mintedByOwner: false,
  });
  return {
    source: "project",
    name: record.ref.name,
    projectId,
    scopeProjectId: record.scopeProjectId,
    title: record.title,
    credential: record.credential,
  };
}

describe("chat.queue.held, resume/edit clearing deliveryIssue, and read-scope guards", () => {
  let db: DatabaseSync;
  let service: ReturnType<typeof createSessionInputDeliveryService>;
  const sessionKey = "agent:main:aa:arc-1p";
  const otherProjectSessionKey = "agent:main:aa:other-proj";

  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    mocks.db = db;
    mocks.loadSessionEntry.mockReset().mockImplementation((key: string) => ({
      cfg: {},
      canonicalKey: key.trim(),
      storePath: "/tmp/test-sessions.json",
      entry: {
        sessionId: key.trim() === otherProjectSessionKey ? "session-other-proj" : "session-arc-1p",
        title: key.trim() === otherProjectSessionKey ? "Other chat" : "Arc 1p",
      },
    }));
    mocks.sessionIndexGet.mockReset().mockImplementation((key: string) => {
      if (key === sessionKey) {
        return { sessionKey, title: "Arc 1p", pinLabel: null, projectId: "proj-1p", agentId: "main" };
      }
      if (key === otherProjectSessionKey) {
        return {
          sessionKey: otherProjectSessionKey,
          title: "Other chat",
          pinLabel: null,
          projectId: "proj-other",
          agentId: "main",
        };
      }
      return null;
    });
    mocks.getSessionProjectIds.mockReset().mockReturnValue(
      new Map([
        [sessionKey, "proj-1p"],
        [otherProjectSessionKey, "proj-other"],
      ]),
    );
    mocks.listProjects.mockReset().mockReturnValue([
      { id: "proj-1p", name: "Player One" },
      { id: "proj-other", name: "Other Project" },
    ]);

    const store = createSessionInputQueueStore(db);
    service = createSessionInputDeliveryService({
      store,
      logger: { warn: () => {}, info: () => {} },
      hasPersisted: async () => false,
      trySteer: () => false,
      runTurn: async () => {},
      appendFailureNotice: async () => {},
      preprocessComposerAudio: async () => {
        throw new Error("Workspace attachment is not valid audio");
      },
    });
    const adapter: GatewayComposerQueueService = {
      getComposerQueueSnapshot: (k) => service.getComposerQueueSnapshot(k),
      enqueueComposerMessage: (p) => service.enqueueComposerMessage(p),
      upsertComposerSessionSettings: (p) => service.upsertComposerSessionSettings(p),
      editComposerItem: (p) => service.editComposerItem(p),
      removeComposerItem: async (p) => service.removeComposerItem(p),
      clearComposerQueue: (p) => service.clearComposerQueue(p),
      pauseComposerQueue: (p) => service.pauseComposerQueue(p),
      resumeComposerQueue: (p) => service.resumeComposerQueue(p),
      reorderComposerQueue: (p) => service.reorderComposerQueue(p),
      notifySessionTurnEnded: (k) => service.notifySessionTurnEnded(k),
    };
    setGatewayComposerQueueService(adapter);
  });

  afterEach(() => {
    clearGatewayComposerQueueService();
    service.stop();
    mocks.db = null;
    db.close();
  });

  function seedErrorHeldItem(
    key = sessionKey,
    issue = "Workspace attachment is not valid audio",
    idempotencyKey = `msg-audio-${key}`,
  ) {
    const store = createSessionInputQueueStore(db);
    const enq = store.enqueueComposerMessage({
      delivery: {
        sessionKey: key,
        idempotencyKey,
        input: {
          kind: "user",
          text: "Walk through the launch checklist notes",
          displayText: "Walk through the launch checklist notes",
          attachments: [
            {
              workspaceId: "ws-1",
              path: "attachments/launch-notes.webm",
              fileName: "launch-notes.webm",
              mimeType: "audio/webm",
              size: 1200,
              origin: "voice-recorder",
            },
          ],
        },
        steerMode: "defer",
      },
      displayText: "Walk through the launch checklist notes",
      attachments: [{ mimeType: "audio/webm", fileName: "launch-notes.webm", origin: "voice-recorder" }],
      steerMode: "defer",
    });
    store.updateComposerItemFields({
      deliveryId: enq.deliveryId,
      sessionKey: key,
      deliveryIssue: issue,
      bumpRevision: false,
    });
    store.setComposerQueuePaused({
      sessionKey: key,
      paused: true,
      pauseReason: "error",
    });
    return enq.deliveryId;
  }

  it("matches sessions.list read scope and fences apps and software callers on both RPC and broadcast", () => {
    expect(resolveRequiredOperatorScopeForMethod("chat.queue.held")).toBe(READ_SCOPE);
    expect(projectScopeOf("chat.queue.held")).toEqual(projectScopeOf("sessions.list"));
    expect(PLATFORM_CALLER_READ_METHOD_POLICY["chat.queue.held"]).toEqual(
      PLATFORM_CALLER_READ_METHOD_POLICY["sessions.list"],
    );
    expect(resolvePlatformCallerMethodTier("chat.queue.held")).toBeNull();
    expect(EVENT_SCOPE_GUARDS["chat.queue.held.changed"]).toEqual([READ_SCOPE]);
    expect(eventProjectScopeOf("chat.queue.held.changed")).toBe("instance");
    expect(PLATFORM_CALLER_EVENT_POLICY["chat.queue.held.changed"]).toBe("fence");
  });

  it("refuses chat.queue.held to connections without operator.read, nodes, project apps, and software callers", async () => {
    seedErrorHeldItem();
    const { client: noScopeClient } = makeWsClient({ connId: "conn-no-scope", scopes: [] });
    const respondNoScope = vi.fn();
    await handleGatewayRequest({
      req: { type: "req", id: "req-1", method: "chat.queue.held", params: {} },
      client: noScopeClient,
      isWebchatConnect: () => false,
      respond: respondNoScope,
      context: { chatAbortControllers: new Map(), dedupe: new Map() } as never,
      extraHandlers: chatQueueHandlers,
    });
    expect(respondNoScope).toHaveBeenCalledTimes(1);
    expect(respondNoScope.mock.calls[0]?.[0]).toBe(false);
    expect(respondNoScope.mock.calls[0]?.[1]).toBeUndefined();
    expect(String(respondNoScope.mock.calls[0]?.[2]?.message ?? "")).toContain("operator.read");

    const { client: nodeClient } = makeWsClient({ connId: "conn-node", role: "node", scopes: [] });
    const respondNode = vi.fn();
    await handleGatewayRequest({
      req: { type: "req", id: "req-2", method: "chat.queue.held", params: {} },
      client: nodeClient,
      isWebchatConnect: () => false,
      respond: respondNode,
      context: { chatAbortControllers: new Map(), dedupe: new Map() } as never,
      extraHandlers: chatQueueHandlers,
    });
    expect(respondNode.mock.calls[0]?.[0]).toBe(false);
    expect(respondNode.mock.calls[0]?.[1]).toBeUndefined();

    const appMark = mintProjectAppMark("proj-1p");
    try {
      const { client: projectAppClient } = makeWsClient({
        connId: "conn-app",
        scopes: [READ_SCOPE, WRITE_SCOPE],
        app: appMark,
      });
      const respondApp = vi.fn();
      await handleGatewayRequest({
        req: { type: "req", id: "req-app", method: "chat.queue.held", params: {} },
        client: projectAppClient,
        isWebchatConnect: () => false,
        respond: respondApp,
        context: { chatAbortControllers: new Map(), dedupe: new Map() } as never,
        extraHandlers: chatQueueHandlers,
      });
      expect(respondApp.mock.calls[0]?.[0]).toBe(false);
      expect(respondApp.mock.calls[0]?.[1]).toBeUndefined();
    } finally {
      getAppCredentialStore().revoke(appMark.credential);
    }

    const { client: swClient } = makeWsClient({
      connId: "conn-sw",
      scopes: [READ_SCOPE],
      platformCaller: true,
    });
    const respondSw = vi.fn();
    await handleGatewayRequest({
      req: { type: "req", id: "req-3", method: "chat.queue.held", params: {} },
      client: swClient,
      isWebchatConnect: () => false,
      respond: respondSw,
      context: { chatAbortControllers: new Map(), dedupe: new Map() } as never,
      extraHandlers: chatQueueHandlers,
    });
    expect(respondSw.mock.calls[0]?.[0]).toBe(false);
    expect(respondSw.mock.calls[0]?.[1]).toBeUndefined();
  });

  it("returns held error items filtered by projectId with real chat titles, clears on resume/edit, and re-holds on a new failure", async () => {
    const deliveryId = seedErrorHeldItem(sessionKey, "Workspace attachment is not valid audio", "msg-audio-1");
    seedErrorHeldItem(otherProjectSessionKey, "Upstream error", "msg-other-1");
    // User-paused session must NOT appear in chat.queue.held.
    const store = createSessionInputQueueStore(db);
    store.enqueueComposerMessage({
      delivery: {
        sessionKey: "agent:main:aa:user-paused",
        idempotencyKey: "msg-user-paused",
        input: { kind: "user", text: "Paused by hand" },
        steerMode: "defer",
      },
      steerMode: "defer",
    });
    store.setComposerQueuePaused({
      sessionKey: "agent:main:aa:user-paused",
      paused: true,
      pauseReason: "user",
    });

    const { client: readClient } = makeWsClient({ connId: "conn-read", scopes: [READ_SCOPE] });

    // Project-scoped query returns only proj-1p's held item and omits proj-other's.
    const respondScoped = vi.fn();
    await handleGatewayRequest({
      req: { type: "req", id: "req-held-scoped", method: "chat.queue.held", params: { projectId: "proj-1p" } },
      client: readClient,
      isWebchatConnect: () => true,
      respond: respondScoped,
      context: { chatAbortControllers: new Map(), dedupe: new Map() } as never,
      extraHandlers: chatQueueHandlers,
    });
    expect(respondScoped.mock.calls[0]?.[0]).toBe(true);
    const scopedPayload = respondScoped.mock.calls[0]?.[1] as {
      items: Array<{
        sessionKey: string;
        chatTitle?: string;
        agentId?: string;
        projectId?: string;
        projectName?: string;
        heldCount: number;
        deliveryIssue: string;
        hasAttachments: boolean;
      }>;
    };
    expect(scopedPayload.items).toHaveLength(1);
    expect(scopedPayload.items[0]).toMatchObject({
      sessionKey,
      chatTitle: "Arc 1p",
      agentId: "main",
      projectId: "proj-1p",
      projectName: "Player One",
      heldCount: 1,
      deliveryIssue: "Workspace attachment is not valid audio",
      hasAttachments: true,
    });

    // Editing a row also clears stale deliveryIssue.
    const edited = store.editComposerItem({
      sessionKey,
      idempotencyKey: "msg-audio-1",
      text: "Updated checklist notes",
      editor: { ownerAuthority: true },
    });
    expect(edited.ok).toBe(true);
    if (edited.ok) {
      expect(edited.item.deliveryIssue).toBeUndefined();
    }

    // Re-seed an error hold, then resume: resume clears deliveryIssue and clears chat.queue.held.
    store.updateComposerItemFields({
      deliveryId,
      sessionKey,
      deliveryIssue: "Workspace attachment is not valid audio",
      bumpRevision: false,
    });
    store.setComposerQueuePaused({ sessionKey, paused: true, pauseReason: "error" });

    const resumed = service.resumeComposerQueue({ sessionKey });
    expect(resumed.queue.paused).toBe(false);
    expect(resumed.queue.items[0]?.deliveryIssue).toBeUndefined();

    const respondAfterResume = vi.fn();
    await handleGatewayRequest({
      req: { type: "req", id: "req-held-2", method: "chat.queue.held", params: { projectId: "proj-1p" } },
      client: readClient,
      isWebchatConnect: () => true,
      respond: respondAfterResume,
      context: { chatAbortControllers: new Map(), dedupe: new Map() } as never,
      extraHandlers: chatQueueHandlers,
    });
    const afterPayload = respondAfterResume.mock.calls[0]?.[1] as { items: unknown[] } | undefined;
    expect(afterPayload?.items).toEqual([]);

    // A subsequent failure after resume records the new deliveryIssue and re-holds the queue.
    store.updateComposerItemFields({
      deliveryId,
      sessionKey,
      deliveryIssue: "Audio attachment exceeds 43200000 ms",
      bumpRevision: false,
    });
    store.setComposerQueuePaused({ sessionKey, paused: true, pauseReason: "error" });

    const respondReheld = vi.fn();
    await handleGatewayRequest({
      req: { type: "req", id: "req-held-3", method: "chat.queue.held", params: { projectId: "proj-1p" } },
      client: readClient,
      isWebchatConnect: () => true,
      respond: respondReheld,
      context: { chatAbortControllers: new Map(), dedupe: new Map() } as never,
      extraHandlers: chatQueueHandlers,
    });
    const reheldPayload = respondReheld.mock.calls[0]?.[1] as {
      items: Array<{ sessionKey: string; deliveryIssue: string }>;
    };
    expect(reheldPayload.items).toHaveLength(1);
    expect(reheldPayload.items[0]).toMatchObject({
      sessionKey,
      deliveryIssue: "Audio attachment exceeds 43200000 ms",
    });
  });

  it("delivers chat.queue.held.changed only to operator clients with READ_SCOPE, omits message text, and emits held:false after a restart", () => {
    const readOp = makeWsClient({ connId: "op-read", scopes: [READ_SCOPE] });
    const adminOp = makeWsClient({ connId: "op-admin", scopes: [ADMIN_SCOPE, WRITE_SCOPE] });
    const noScopeOp = makeWsClient({ connId: "op-none", scopes: [] });
    const nodePeer = makeWsClient({ connId: "node-1", role: "node", scopes: [] });
    const swPeer = makeWsClient({ connId: "sw-1", scopes: [READ_SCOPE], platformCaller: true });
    const appMark = mintProjectAppMark("proj-1p");
    getAppCredentialStore().revoke(appMark.credential);
    const revokedAppPeer = makeWsClient({ connId: "app-revoked", scopes: [READ_SCOPE, WRITE_SCOPE], app: appMark });
    const noScopeAppMark = mintProjectAppMark("proj-1p");
    const noScopeAppPeer = makeWsClient({ connId: "app-no-scope", scopes: [], app: noScopeAppMark });

    const broadcaster = createGatewayBroadcaster({
      clients: new Set([
        readOp.client,
        adminOp.client,
        noScopeOp.client,
        nodePeer.client,
        swPeer.client,
        revokedAppPeer.client,
        noScopeAppPeer.client,
      ]),
    });

    const unsub = wireComposerQueueEvents({
      subscribersOf: () => new Set(),
      broadcastToConnIds: () => {},
      broadcastHeldChanged: (payload) =>
        broadcaster.broadcast("chat.queue.held.changed", payload, { dropIfSlow: true }),
      initialHeldSessions: [otherProjectSessionKey],
    });

    try {
      emitComposerQueueChanged({
        sessionKey,
        paused: true,
        pauseReason: "error",
        revision: 2,
        items: [
          {
            deliveryId: "d-1",
            idempotencyKey: "k-1",
            kind: "message",
            state: "failed",
            text: "secret operator message",
            deliveryIssue: "Workspace attachment is not valid audio",
            cancellable: true,
            editable: false,
            agentRead: false,
            createdAt: 1000,
            updatedAt: 2000,
          },
        ],
      });

      expect(readOp.frames).toHaveLength(1);
      expect(readOp.frames[0]?.event).toBe("chat.queue.held.changed");
      expect(readOp.frames[0]?.payload).toMatchObject({ sessionKey, held: true });
      expect(JSON.stringify(readOp.frames[0]?.payload)).not.toContain("secret operator message");
      expect(adminOp.frames).toHaveLength(1);
      expect(noScopeOp.frames).toHaveLength(0);
      expect(nodePeer.frames).toHaveLength(0);
      expect(swPeer.frames).toHaveLength(0);
      expect(revokedAppPeer.frames).toHaveLength(0);
      expect(noScopeAppPeer.frames).toHaveLength(0);

      // Post-restart session seeded via initialHeldSessions emits held: false when cleared/resumed.
      emitComposerQueueChanged({
        sessionKey: otherProjectSessionKey,
        paused: false,
        pauseReason: null,
        revision: 3,
        items: [],
      });

      expect(readOp.frames).toHaveLength(2);
      expect(readOp.frames[1]?.event).toBe("chat.queue.held.changed");
      expect(readOp.frames[1]?.payload).toMatchObject({ sessionKey: otherProjectSessionKey, held: false });
    } finally {
      unsub();
      getAppCredentialStore().revoke(noScopeAppMark.credential);
    }
  });
});
