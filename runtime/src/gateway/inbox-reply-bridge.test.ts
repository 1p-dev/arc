import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGatewaySessionInputDeliveryService } from "../agents/session-input/gateway.js";
import { createSessionInputQueueStore } from "../agents/session-input/store.js";
import type { OperatorReplyTurnDeliveryParams } from "../channels/operator/request-entries.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";

const mocks = vi.hoisted(() => ({
  loadSessionEntry: vi.fn((sessionKey: string) => ({
    cfg: { agents: { list: [{ id: "alpha", default: true }] } },
    entry: { sessionId: "sid-alpha-live" },
    canonicalKey: sessionKey,
    storePath: "test-sessions.db",
  })),
  resolveGatewaySessionStoreTarget: vi.fn((params: { key: string }) => ({
    canonicalKey: params.key,
    storePath: "test-sessions.db",
    storeKeys: [params.key],
  })),
  updateSessionStoreKeys: vi.fn(async () => ({
    ok: true,
    entry: { sessionId: "sid-fresh-1", playerOneSessionVersion: 1 },
    lineage: {},
  })),
  deleteIfSessionId: vi.fn(async () => {}),
  ensureAndBindSessionGeneration: vi.fn(() => ({ ok: true })),
  resolveSessionGenerationIdentity: vi.fn(() => ({})),
  projectSessionLineage: vi.fn(),
  getProject: vi.fn((id: string) => (id === "proj-known" ? { id } : null)),
  assignInitialSessionProject: vi.fn(async () => {}),
  getChat: vi.fn(() => null),
  loadConfig: vi.fn(() => ({ agents: { list: [{ id: "alpha", default: true }] } })),
  isAuthorizedSessionAgent: vi.fn(() => true),
  steerSystemEntryIntoActiveRun: vi.fn(() => false),
  steerIntoActiveRun: vi.fn(() => false),
  appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true })),
  appendInlineUserTurnRejectionSystemEntry: vi.fn(async () => ({ ok: true })),
}));

vi.mock("./session-utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session-utils.js")>();
  return {
    ...actual,
    loadSessionEntry: mocks.loadSessionEntry,
    readSessionMessagesAsync: vi.fn(async () => []),
    resolveGatewaySessionStoreTarget: mocks.resolveGatewaySessionStoreTarget,
    resolveSessionTranscriptCandidates: vi.fn(() => []),
  };
});

vi.mock("../config/sessions.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/sessions.js")>();
  return {
    ...actual,
    SessionStore: { ...actual.SessionStore, deleteIfSessionId: mocks.deleteIfSessionId },
    updateSessionStoreKeys: mocks.updateSessionStoreKeys,
  };
});

vi.mock("./session-generation-identity.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session-generation-identity.js")>();
  return {
    ...actual,
    ensureAndBindSessionGeneration: mocks.ensureAndBindSessionGeneration,
    resolveSessionGenerationIdentity: mocks.resolveSessionGenerationIdentity,
  };
});

vi.mock("../sessions/session-lineage-stamp.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sessions/session-lineage-stamp.js")>();
  return {
    ...actual,
    projectSessionLineage: mocks.projectSessionLineage,
  };
});

vi.mock("../projects/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../projects/store.js")>();
  return {
    ...actual,
    getProject: mocks.getProject,
  };
});

vi.mock("../sessions/session-project-change.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sessions/session-project-change.js")>();
  return {
    ...actual,
    assignInitialSessionProject: mocks.assignInitialSessionProject,
  };
});

vi.mock("../chat-catalog/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chat-catalog/store.js")>();
  return {
    ...actual,
    getChat: mocks.getChat,
    listChats: vi.fn(() => []),
  };
});

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    loadConfig: mocks.loadConfig,
  };
});

vi.mock("../agents/session-agent-authority.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/session-agent-authority.js")>();
  return {
    ...actual,
    isAuthorizedSessionAgent: mocks.isAuthorizedSessionAgent,
  };
});

vi.mock("../agents/steering.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/steering.js")>();
  return {
    ...actual,
    steerSystemEntryIntoActiveRun: mocks.steerSystemEntryIntoActiveRun,
    steerIntoActiveRun: mocks.steerIntoActiveRun,
  };
});

vi.mock("./system-entry.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./system-entry.js")>();
  return {
    ...original,
    appendSystemEntryInSessionLane: mocks.appendSystemEntryInSessionLane,
  };
});

vi.mock("./inline-user-turn-limit.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./inline-user-turn-limit.js")>();
  return {
    ...original,
    appendInlineUserTurnRejectionSystemEntry: mocks.appendInlineUserTurnRejectionSystemEntry,
  };
});

import { createInboxReplyBridge } from "./inbox-reply-bridge.js";

const databases: Array<{ close(): void }> = [];

afterEach(() => {
  vi.clearAllMocks();
  for (const db of databases.splice(0)) {
    db.close();
  }
});

function makeRealSessionInputSetup() {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  databases.push(db);
  migratePlayerOneDb(db);
  const store = createSessionInputQueueStore(db);
  const deliveredIds: string[] = [];
  const service = createGatewaySessionInputDeliveryService({
    store,
    logger: { warn: vi.fn() },
    subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
    runFromStoredAuthority: vi.fn(async (runParams) => ({ runId: String(runParams.idempotencyKey ?? "") })),
  });
  const bridge = createInboxReplyBridge({
    // Mirrors server.impl.ts: plain `service.deliver`, NEVER `deliverWithRunAuthority`.
    deliverSessionInput: async (params) => {
      const receipt = await service.deliver(params);
      deliveredIds.push(receipt.deliveryId);
      return receipt;
    },
    readRunDispatchId: (deliveryId) => service.readRunDispatchIdForGateway(deliveryId),
  });
  return { store, service, bridge, deliveredIds };
}

function makeBaseReplyParams(
  overrides: Partial<OperatorReplyTurnDeliveryParams> = {},
): OperatorReplyTurnDeliveryParams {
  return {
    sessionKey: "agent:alpha:aa:chat-1",
    idempotencyKey: "op-reply:req-1:1",
    steerMode: "defer",
    operatorText: "Can you double-check the totals?",
    entryContextText: "[Inbox Entry req-1]\nTitle: Approve invoice?",
    origin: "operator",
    data: {
      source: "operator-request",
      kind: "ask",
      fromLabel: "Alpha Chat",
      uiMessage: "Operator replied",
      requestId: "req-1",
      event: "reply",
      via: "in-app",
      replyText: "Can you double-check the totals?",
    },
    ...overrides,
  };
}

describe("inbox-reply-bridge through real session-input delivery service (P1-1, P1-2, P2-2, P2-3)", () => {
  it("delivers plain text replies as deferred system turns with ZERO run authority and returns the exact runDispatchId (P1-1, P2-3)", async () => {
    const { store, bridge, deliveredIds } = makeRealSessionInputSetup();

    const result = await bridge.deliverReplyTurn!(makeBaseReplyParams());
    expect(result.delivered).toBe(true);
    expect(result.runId).toBeTruthy();
    expect(deliveredIds).toHaveLength(1);

    const row = store.get(deliveredIds[0])!;
    expect(row).toBeDefined();
    // P1-1: never carries owner run authority or owner-turn authorization
    expect(row.payload.runAuthority).toBeUndefined();
    expect(row.payload.ownerTurnAuthorized).toBeUndefined();
    expect(row.payload.steerMode).toBe("defer");
    expect(row.payload.input.kind).toBe("system");
    // P2-3: returned runId is the exact store-generated runDispatchId, NOT deliveryId
    expect(result.runId).toBe(row.payload.runDispatchId);
    expect(result.runId).not.toBe(row.deliveryId);

    // Wiring guard: server.impl.ts must wire createInboxReplyBridge through sessionInputService.deliver, never deliverWithRunAuthority
    const serverImpl = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "server.impl.ts"), "utf8");
    const bridgeBlock = serverImpl.slice(
      serverImpl.indexOf("const inboxReplyBridge = createInboxReplyBridge("),
      serverImpl.indexOf("installOperatorChatBridge("),
    );
    expect(bridgeBlock).toContain("sessionInputService.deliver(params)");
    expect(bridgeBlock).not.toContain("deliverWithRunAuthority");
  });

  it("delivers replies with workspace attachments through real session-input without throwing, with ZERO run authority and non-owner provenance for Arc app callers (P1-2)", async () => {
    const { store, bridge, deliveredIds } = makeRealSessionInputSetup();

    const result = await bridge.deliverReplyTurn!(
      makeBaseReplyParams({
        idempotencyKey: "op-reply:req-1:attach-1",
        attachments: [
          {
            workspaceId: "ws-1",
            path: "docs/spec.pdf",
            fileName: "spec.pdf",
            mimeType: "application/pdf",
            size: 1234,
          },
        ],
        data: {
          source: "operator-request",
          kind: "ask",
          fromLabel: "Alpha Chat",
          uiMessage: "Operator replied",
          requestId: "req-1",
          event: "reply",
          via: "arc-app",
          replyText: "See attached spec",
        },
      }),
    );

    expect(result.delivered).toBe(true);
    expect(result.runId).toBeTruthy();
    expect(deliveredIds).toHaveLength(1);

    const row = store.get(deliveredIds[0])!;
    expect(row).toBeDefined();
    // P1-1 / P1-2: no run authority, no owner-turn authorization, deferred user turn with attachments
    expect(row.payload.runAuthority).toBeUndefined();
    expect(row.payload.ownerTurnAuthorized).toBeUndefined();
    expect(row.payload.steerMode).toBe("defer");
    expect(row.payload.input.kind).toBe("user");
    if (row.payload.input.kind === "user") {
      expect(row.payload.input.attachments).toHaveLength(1);
      // App-originated user turn carries explicit external_user provenance with origin "api", NEVER owner
      expect(row.payload.input.inputProvenance).toMatchObject({
        kind: "external_user",
        sourceChannel: "arc-app",
        origin: "api",
      });
    }
    expect(result.runId).toBe(row.payload.runDispatchId);
    expect(result.runId).not.toBe(row.deliveryId);
  });

  it("fails closed and rolls back fresh session creation when projectId is unknown or project binding throws (P2-2)", async () => {
    const { bridge } = makeRealSessionInputSetup();

    // 1. Unknown projectId: refuses BEFORE creating any session
    const unknownRes = await bridge.resolveReplySession!({
      agentId: "alpha",
      projectId: "proj-does-not-exist",
      preferFresh: true,
    });
    expect(unknownRes).toMatchObject({ ok: false, error: "session_create_failed" });
    expect(mocks.updateSessionStoreKeys).not.toHaveBeenCalled();

    // 2. assignInitialSessionProject throws: deletes the newly created session and returns session_create_failed
    mocks.assignInitialSessionProject.mockRejectedValueOnce(new Error("db locked"));
    const bindFailRes = await bridge.resolveReplySession!({
      agentId: "alpha",
      projectId: "proj-known",
      preferFresh: true,
    });
    expect(bindFailRes).toMatchObject({ ok: false, error: "session_create_failed" });
    expect(mocks.deleteIfSessionId).toHaveBeenCalledWith(
      "test-sessions.db",
      expect.stringMatching(/^agent:alpha:/),
      "sid-fresh-1",
    );
  });
});
