import fs, { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGatewaySessionInputDeliveryService } from "../agents/session-input/gateway.js";
import { createSessionInputQueueStore } from "../agents/session-input/store.js";
import type { OperatorReplyTurnDeliveryParams } from "../channels/operator/request-entries.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { appendAttachmentManifestToText } from "../sessions/chat-attachment-manifest-codec.js";
import { inputProvenanceAllowsCommands, localSourceModelMarker } from "../sessions/input-provenance.js";

const mocks = vi.hoisted(() => ({
  loadSessionEntry: vi.fn(
    (
      sessionKey: string,
    ): {
      cfg: { agents: { list: Array<{ id: string; default?: boolean }> } };
      entry: { sessionId: string; acp?: { agent: string } };
      canonicalKey: string;
      storePath: string;
    } => ({
      cfg: { agents: { list: [{ id: "alpha", default: true }] } },
      entry: { sessionId: "sid-alpha-live" },
      canonicalKey: sessionKey,
      storePath: "test-sessions.db",
    }),
  ),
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
  workspaceDir: "",
  requireWorkspaceFileAccess: vi.fn(async (..._args: unknown[]) => ({ workspace: { id: "ws-1", localPath: "" } })),
}));

// The agent's own workspace is `ws-1`. The access rule itself is tested in inbox-reply-files.test.ts.
vi.mock("../workspaces/access.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../workspaces/access.js")>()),
  requireWorkspaceFileAccess: mocks.requireWorkspaceFileAccess,
}));
vi.mock("../workspaces/manager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../workspaces/manager.js")>()),
  getAgentWorkspaceIdSync: () => "ws-1",
}));
vi.mock("../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/policy/local-resource-principal.js")>()),
  isAgentJailed: () => false,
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

function writeWorkspaceFixture(relative: string, body = "fixture"): void {
  const full = path.join(mocks.workspaceDir, ...relative.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body);
}

beforeEach(() => {
  mocks.workspaceDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "inbox-reply-bridge-ws-")));
  const stateDir = path.join(mocks.workspaceDir, ".state");
  fs.mkdirSync(stateDir, { recursive: true });
  vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
  setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  writeWorkspaceFixture("docs/spec.pdf", "spec");
  writeWorkspaceFixture("attachments/a.pdf", "pdf");
  writeWorkspaceFixture("attachments/n.webm", "audio");
  mocks.requireWorkspaceFileAccess.mockImplementation(async () => ({
    workspace: { id: "ws-1", localPath: mocks.workspaceDir },
  }));
  mocks.loadSessionEntry.mockImplementation((sessionKey: string) => ({
    cfg: { agents: { list: [{ id: "alpha", default: true }] } },
    entry: { sessionId: "sid-alpha-live" },
    canonicalKey: sessionKey,
    storePath: "test-sessions.db",
  }));
});

afterEach(() => {
  vi.clearAllMocks();
  for (const db of databases.splice(0)) {
    db.close();
  }
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  vi.unstubAllEnvs();
  if (mocks.workspaceDir) {
    fs.rmSync(mocks.workspaceDir, { recursive: true, force: true });
    mocks.workspaceDir = "";
  }
});

function makeRealSessionInputSetup() {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  databases.push(db);
  migratePlayerOneDb(db);
  const store = createSessionInputQueueStore(db);
  const deliveredIds: string[] = [];
  const runFromStoredAuthority = vi.fn(async (runParams: { idempotencyKey?: string }) => ({
    runId: String(runParams.idempotencyKey ?? ""),
  }));
  const service = createGatewaySessionInputDeliveryService({
    store,
    logger: { warn: vi.fn() },
    subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
    runFromStoredAuthority,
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
  return { store, service, bridge, deliveredIds, runFromStoredAuthority };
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
        operatorText: "/model other/model hello",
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
      // A PDF goes by name alone: only a recording is handed to the queue.
      expect(row.payload.input.attachments).toBeUndefined();
      // App-originated user turn carries explicit external_user provenance with origin "api", NEVER owner
      expect(row.payload.input.inputProvenance).toMatchObject({
        kind: "external_user",
        sourceChannel: "in-app",
        origin: "api",
      });
      // The operator's own words, so no sender label; and words only, never a command.
      expect(localSourceModelMarker(row.payload.input.inputProvenance)).toBeUndefined();
      expect(row.payload.input.text).toBe(
        appendAttachmentManifestToText("/model other/model hello", [
          {
            workspaceId: "ws-1",
            path: "docs/spec.pdf",
            fileName: "spec.pdf",
            mimeType: "application/pdf",
            size: 1234,
          },
        ]),
      );
      expect(inputProvenanceAllowsCommands(row.payload.input.inputProvenance)).toBe(false);
    }
    expect(result.runId).toBe(row.payload.runDispatchId);
    expect(result.runId).not.toBe(row.deliveryId);
  });

  const PDF = {
    workspaceId: "ws-1",
    path: "attachments/a.pdf",
    fileName: "a.pdf",
    mimeType: "application/pdf",
    size: 9,
  };

  it("names the file of a reply without words, and no placeholder", async () => {
    const { store, bridge, deliveredIds } = makeRealSessionInputSetup();
    await bridge.deliverReplyTurn!(makeBaseReplyParams({ operatorText: "", attachments: [PDF] }));
    const { input } = store.get(deliveredIds[0])!.payload;
    expect(input).toMatchObject({
      kind: "user",
      text: appendAttachmentManifestToText("", [PDF]),
      inboundReadGrants: [{ workspaceId: "ws-1", path: "attachments/a.pdf" }],
    });
    expect(input).not.toHaveProperty("attachments");
  });

  it("still delivers a user turn with read grants when operatorText already holds the exact manifest", async () => {
    const { store, bridge, deliveredIds } = makeRealSessionInputSetup();
    const exactManifest = appendAttachmentManifestToText("", [PDF]);
    await bridge.deliverReplyTurn!(makeBaseReplyParams({ operatorText: exactManifest, attachments: [] }));
    const { input } = store.get(deliveredIds[0])!.payload;
    expect(input).toMatchObject({
      kind: "user",
      text: exactManifest,
      inboundReadGrants: [{ workspaceId: "ws-1", path: "attachments/a.pdf" }],
    });
  });

  it("re-verifies queued read grants at turn start and drops any file swapped for a symlink", async () => {
    const { service, bridge, runFromStoredAuthority } = makeRealSessionInputSetup();
    await bridge.deliverReplyTurn!(
      makeBaseReplyParams({
        idempotencyKey: "op-reply:req-1:grant-live",
        operatorText: "Check this picture",
        attachments: [PDF],
        origin: "api",
      }),
    );
    service.start();
    try {
      await service.drainNow();
      await service.waitForIdle();
    } finally {
      service.stop();
    }
    expect(runFromStoredAuthority).toHaveBeenCalledTimes(1);
    const firstCall = runFromStoredAuthority.mock.calls[0] as unknown[];
    expect(firstCall[8]).toEqual([
      {
        workspaceId: "ws-1",
        workspaceRoot: mocks.workspaceDir,
        relativePath: "attachments/a.pdf",
        realPath: path.join(mocks.workspaceDir, "attachments", "a.pdf"),
      },
    ]);
    expect(firstCall[9]).toBe("[Inbox Entry req-1]\nTitle: Approve invoice?");

    // If the file is swapped for a symlink before turn dispatch, the grant is dropped (fail closed).
    const setup2 = makeRealSessionInputSetup();
    await setup2.bridge.deliverReplyTurn!(
      makeBaseReplyParams({
        idempotencyKey: "op-reply:req-1:grant-swapped",
        operatorText: "Check this picture",
        attachments: [PDF],
        origin: "api",
      }),
    );
    const secretFile = path.join(mocks.workspaceDir, "secret.txt");
    fs.writeFileSync(secretFile, "secret");
    fs.unlinkSync(path.join(mocks.workspaceDir, "attachments", "a.pdf"));
    fs.symlinkSync(secretFile, path.join(mocks.workspaceDir, "attachments", "a.pdf"));
    setup2.service.start();
    try {
      await setup2.service.drainNow();
      await setup2.service.waitForIdle();
    } finally {
      setup2.service.stop();
    }
    expect(setup2.runFromStoredAuthority).toHaveBeenCalledTimes(1);
    const secondCall = setup2.runFromStoredAuthority.mock.calls[0] as unknown[];
    const secondParams = secondCall[0] as { message: string; extraSystemPrompt?: string };
    expect(secondParams.message).not.toContain("no longer there");
    expect(secondParams.message).not.toContain("could not be passed on");
    expect(secondParams.extraSystemPrompt).toContain('The attached file "a.pdf" could not be passed on.');
    expect(secondParams.extraSystemPrompt).not.toContain("no longer there");
    expect(secondCall[8]).toBeUndefined();
    expect(secondCall[9]).toContain("[Inbox Entry req-1]");
    expect(secondCall[9]).toContain('The attached file "a.pdf" could not be passed on.');
    expect(secondCall[9]).not.toContain("no longer there");

    // If an attached file is deleted before turn dispatch while still authorized, the turn runs with the person's
    // own words unchanged and passes the missing-file notice via extraSystemPrompt (not in the user message).
    fs.unlinkSync(path.join(mocks.workspaceDir, "attachments", "a.pdf"));
    fs.writeFileSync(path.join(mocks.workspaceDir, "attachments", "a.pdf"), "pdf-bytes");
    const setup3 = makeRealSessionInputSetup();
    await setup3.bridge.deliverReplyTurn!(
      makeBaseReplyParams({
        idempotencyKey: "op-reply:req-1:grant-deleted",
        operatorText: "Check this picture",
        attachments: [PDF],
        origin: "api",
      }),
    );
    fs.unlinkSync(path.join(mocks.workspaceDir, "attachments", "a.pdf"));
    setup3.service.start();
    try {
      await setup3.service.drainNow();
      await setup3.service.waitForIdle();
    } finally {
      setup3.service.stop();
    }
    expect(setup3.runFromStoredAuthority).toHaveBeenCalledTimes(1);
    const thirdCall = setup3.runFromStoredAuthority.mock.calls[0] as unknown[];
    const thirdParams = thirdCall[0] as { message: string; extraSystemPrompt?: string };
    expect(thirdParams.message).toBe(appendAttachmentManifestToText("Check this picture", [PDF]));
    expect(thirdParams.extraSystemPrompt).toContain("[Inbox Entry req-1]");
    expect(thirdParams.extraSystemPrompt).toContain('The attached file "a.pdf" is no longer there.');
    expect(thirdParams.extraSystemPrompt).not.toContain("could not be passed on");
    expect(thirdCall[8]).toBeUndefined();
    expect(thirdCall[9]).toContain("[Inbox Entry req-1]");
    expect(thirdCall[9]).toContain('The attached file "a.pdf" is no longer there.');
    expect(thirdCall[9]).not.toContain("could not be passed on");

    // If workspace access is withdrawn before turn start, the file is NOT called "no longer there" — only
    // "could not be passed on", with no reason and nothing about where it is.
    fs.writeFileSync(path.join(mocks.workspaceDir, "attachments", "a.pdf"), "pdf-bytes");
    const setup4 = makeRealSessionInputSetup();
    await setup4.bridge.deliverReplyTurn!(
      makeBaseReplyParams({
        idempotencyKey: "op-reply:req-1:grant-revoked",
        operatorText: "Check this picture",
        attachments: [PDF],
        origin: "api",
      }),
    );
    fs.unlinkSync(path.join(mocks.workspaceDir, "attachments", "a.pdf"));
    mocks.requireWorkspaceFileAccess.mockRejectedValueOnce(new Error("workspace_access_required"));
    mocks.requireWorkspaceFileAccess.mockRejectedValueOnce(new Error("workspace_access_required"));
    setup4.service.start();
    try {
      await setup4.service.drainNow();
      await setup4.service.waitForIdle();
    } finally {
      setup4.service.stop();
    }
    expect(setup4.runFromStoredAuthority).toHaveBeenCalledTimes(1);
    const fourthCall = setup4.runFromStoredAuthority.mock.calls[0] as unknown[];
    const fourthParams = fourthCall[0] as { message: string; extraSystemPrompt?: string };
    expect(fourthParams.message).toBe(appendAttachmentManifestToText("Check this picture", [PDF]));
    expect(fourthParams.extraSystemPrompt).toContain('The attached file "a.pdf" could not be passed on.');
    expect(fourthParams.extraSystemPrompt).not.toContain("no longer there");
    expect(fourthParams.extraSystemPrompt).not.toContain("workspace_access_required");
    expect(fourthCall[8]).toBeUndefined();
    expect(fourthCall[9]).toContain("[Inbox Entry req-1]");
    expect(fourthCall[9]).toContain('The attached file "a.pdf" could not be passed on.');
    expect(fourthCall[9]).not.toContain("no longer there");
    expect(fourthCall[9]).not.toContain("workspace_access_required");

    // An ordinary (non-Inbox) queued user turn with extraSystemPrompt does NOT pass harnessReplyNote (arg 9).
    const setupOrdinary = makeRealSessionInputSetup();
    await setupOrdinary.service.deliver({
      sessionKey: "agent:alpha:aa:chat-1",
      idempotencyKey: "ordinary-chat-turn-1",
      steerMode: "defer",
      input: {
        kind: "user",
        text: "Run the tests",
        extraSystemPrompt: "Ordinary chat page context",
        inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
      },
    });
    setupOrdinary.service.start();
    try {
      await setupOrdinary.service.drainNow();
      await setupOrdinary.service.waitForIdle();
    } finally {
      setupOrdinary.service.stop();
    }
    expect(setupOrdinary.runFromStoredAuthority).toHaveBeenCalledTimes(1);
    const ordinaryCall = setupOrdinary.runFromStoredAuthority.mock.calls[0] as unknown[];
    expect(ordinaryCall.slice(6, 11)).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(ordinaryCall[11]).toBeInstanceOf(AbortSignal);
    expect(ordinaryCall).toHaveLength(12);
  });

  it("hands a recording to the queue, to be transcribed before the turn", async () => {
    const note = { ...PDF, path: "attachments/n.webm", fileName: "n.webm", mimeType: "audio/webm" };
    const recording = { ...note, origin: "voice-recorder" as const };
    const { store, bridge, deliveredIds } = makeRealSessionInputSetup();
    await bridge.deliverReplyTurn!(makeBaseReplyParams({ operatorText: "", attachments: [PDF, recording] }));
    expect(store.get(deliveredIds[0])!.payload.input).toMatchObject({
      text: appendAttachmentManifestToText("", [PDF, recording]),
      attachments: [recording],
      inboundReadGrants: [
        { workspaceId: "ws-1", path: "attachments/a.pdf" },
        { workspaceId: "ws-1", path: "attachments/n.webm" },
      ],
    });
  });

  it("queues nothing when the agent may not use a file, and says why", async () => {
    mocks.requireWorkspaceFileAccess.mockRejectedValueOnce(new Error("workspace_access_required"));
    const { bridge, deliveredIds } = makeRealSessionInputSetup();
    const result = await bridge.deliverReplyTurn!(makeBaseReplyParams({ attachments: [PDF] }));
    expect(result).toEqual({
      delivered: false,
      refusal: `The agent can't open "a.pdf", so your reply wasn't sent.`,
    });
    expect(deliveredIds).toEqual([]);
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

  it("refuses Inbox replies to a coding-app session before queueing when harnessTurnOutsideRefusal would reject the turn", async () => {
    const kaiSessionKey = "agent:kai:acp:chat-1";
    mocks.loadSessionEntry.mockImplementation((sessionKey: string) => ({
      cfg: {
        agents: {
          list: [{ id: "alpha", default: true }, { id: "kai" }],
        },
      },
      entry:
        sessionKey === kaiSessionKey
          ? { sessionId: "sid-kai-acp", acp: { agent: "claude" } }
          : { sessionId: "sid-alpha-live" },
      canonicalKey: sessionKey,
      storePath: "test-sessions.db",
    }));

    // 1. Reply from the person's own Arc app WITH files to the asking chat: refused before queueing.
    const appWithFiles = makeRealSessionInputSetup();
    const resAppFiles = await appWithFiles.bridge.deliverReplyTurn!(
      makeBaseReplyParams({
        sessionKey: kaiSessionKey,
        idempotencyKey: "op-reply:req-1:kai-app-files",
        operatorText: "See attached",
        attachments: [PDF],
        origin: "operator",
        sameAsAsker: true,
        data: {
          source: "operator-request",
          kind: "ask",
          fromLabel: "kai",
          uiMessage: "Operator replied",
          requestId: "req-1",
          event: "reply",
          via: "arc-app",
          replyText: "See attached",
        },
      }),
    );
    expect(resAppFiles).toEqual({
      delivered: false,
      refusalError: "harness_reply_refused",
      refusal:
        "kai runs on Claude Code, which takes replies with files only from Arc's own page. Your reply wasn't sent. Open this entry in Arc to answer.",
    });
    expect(appWithFiles.deliveredIds).toEqual([]);

    // 2. Reply from Arc's own page WITH files to the asking chat: allowed and queued.
    const pageWithFiles = makeRealSessionInputSetup();
    const resPageFiles = await pageWithFiles.bridge.deliverReplyTurn!(
      makeBaseReplyParams({
        sessionKey: kaiSessionKey,
        idempotencyKey: "op-reply:req-1:kai-page-files",
        operatorText: "See attached",
        attachments: [PDF],
        origin: "operator",
        sameAsAsker: true,
      }),
    );
    expect(resPageFiles.delivered).toBe(true);
    expect(pageWithFiles.deliveredIds).toHaveLength(1);

    // 3. Reply from the person's own Arc app with TEXT ONLY to the asking chat: allowed and queued.
    const appTextOnly = makeRealSessionInputSetup();
    const resAppText = await appTextOnly.bridge.deliverReplyTurn!(
      makeBaseReplyParams({
        sessionKey: kaiSessionKey,
        idempotencyKey: "op-reply:req-1:kai-app-text",
        operatorText: "Go ahead",
        origin: "operator",
        sameAsAsker: true,
        data: {
          source: "operator-request",
          kind: "ask",
          fromLabel: "kai",
          uiMessage: "Operator replied",
          requestId: "req-1",
          event: "reply",
          via: "arc-app",
          replyText: "Go ahead",
        },
      }),
    );
    expect(resAppText.delivered).toBe(true);
    expect(appTextOnly.deliveredIds).toHaveLength(1);

    // 4. Reply from Arc's own page to ANOTHER chat (text-only AND with files): refused before queueing.
    for (const [label, attachments] of [
      ["text-only", undefined],
      ["with-files", [PDF]],
    ] as const) {
      const otherChat = makeRealSessionInputSetup();
      const resOtherChat = await otherChat.bridge.deliverReplyTurn!(
        makeBaseReplyParams({
          sessionKey: kaiSessionKey,
          idempotencyKey: `op-reply:req-1:kai-other-${label}`,
          operatorText: "Please check this",
          ...(attachments ? { attachments: [...attachments] } : {}),
          origin: "api",
          sameAsAsker: false,
        }),
      );
      expect(resOtherChat, label).toEqual({
        delivered: false,
        refusalError: "harness_reply_refused",
        refusal:
          "kai runs on Claude Code, which doesn't take Inbox replies sent to another chat. Your reply wasn't sent. Open the chat in Arc and write there instead.",
      });
      expect(otherChat.deliveredIds, label).toEqual([]);
    }

    // 5. Non-page RPC caller (origin "api", sameAsAsker true) text-only: refused before queueing.
    const cliTextOnly = makeRealSessionInputSetup();
    const resCliText = await cliTextOnly.bridge.deliverReplyTurn!(
      makeBaseReplyParams({
        sessionKey: kaiSessionKey,
        idempotencyKey: "op-reply:req-1:kai-cli-text",
        operatorText: "Go ahead",
        origin: "api",
        sameAsAsker: true,
        data: {
          source: "operator-request",
          kind: "ask",
          fromLabel: "kai",
          uiMessage: "Operator replied",
          requestId: "req-1",
          event: "reply",
          via: "cli",
          replyText: "Go ahead",
        },
      }),
    );
    expect(resCliText).toEqual({
      delivered: false,
      refusalError: "harness_reply_refused",
      refusal:
        "kai runs on Claude Code, which takes replies only from Arc's own page. Your reply wasn't sent. Open this entry in Arc to answer.",
    });
    expect(cliTextOnly.deliveredIds).toEqual([]);
  });

  it("refuses a reply with a forbidden file BEFORE creating a fresh chat on repeated tries", async () => {
    const { bridge } = makeRealSessionInputSetup();
    mocks.requireWorkspaceFileAccess.mockRejectedValue(new Error("workspace_access_required"));

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const res = await bridge.resolveReplySession!({
        agentId: "alpha",
        projectId: "proj-known",
        preferFresh: true,
        operatorText: "See this",
        attachments: [PDF],
      });
      expect(res, `attempt ${attempt}`).toEqual({
        ok: false,
        error: "attachment_refused",
        message: "The agent can't open \"a.pdf\", so your reply wasn't sent.",
      });
    }
    expect(mocks.updateSessionStoreKeys).not.toHaveBeenCalled();
  });
});
