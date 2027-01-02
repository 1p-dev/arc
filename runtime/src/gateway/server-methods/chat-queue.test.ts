import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onComposerQueueChanged } from "../../agents/session-input/composer-queue-events.js";
import { createSessionInputDeliveryService } from "../../agents/session-input/service.js";
import { createSessionInputQueueStore } from "../../agents/session-input/store.js";
import type { QueueSnapshot } from "../../agents/session-input/types.js";
import { ACCOUNT_PIN_SOURCE_NOT_STATED } from "../../config/sessions/account-pin-source.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import {
  clearGatewayComposerQueueService,
  setGatewayComposerQueueService,
  type GatewayComposerQueueService,
} from "../composer-queue-runtime.js";
import { ADMIN_SCOPE, READ_SCOPE, resolveRequiredOperatorScopeForMethod, WRITE_SCOPE } from "../method-scopes.js";

const mocks = vi.hoisted(() => ({
  db: null as DatabaseSync | null,
  abortStop: vi.fn(),
  ensureAppendableSession: vi.fn(),
  loadSessionEntry: vi.fn(),
  requireChatAttachmentRefsAccess: vi.fn(),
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

vi.mock("../../sessions/chat-attachment-manifest.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../sessions/chat-attachment-manifest.js")>();
  return {
    ...actual,
    ensureAppendableSession: (...args: unknown[]) => mocks.ensureAppendableSession(...args),
    requireChatAttachmentRefsAccess: (...args: unknown[]) => mocks.requireChatAttachmentRefsAccess(...args),
  };
});

vi.mock("../../a2a/conversation/admission.js", () => ({
  isA2aHostedChat: () => false,
}));

vi.mock("./chat.js", () => ({
  abortSessionRunsForComposerStop: (...args: unknown[]) => mocks.abortStop(...args),
}));

vi.mock("./reserved-engram-session.js", () => ({
  rejectReservedEngramSessionMutation: () => false,
}));

import { chatQueueHandlers, COMPOSER_QUEUE_DUPLICATE_REASON } from "./chat-queue.js";

function makeClient(deviceId: string, connId: string, opts?: { scopes?: string[]; clientId?: string }) {
  return {
    connId,
    connect: {
      role: "operator",
      scopes: opts?.scopes ?? [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
      device: { id: deviceId },
      client: { id: opts?.clientId ?? "player-one-control-ui", mode: "webchat" },
    },
  } as never;
}

async function callHandler(
  method: keyof typeof chatQueueHandlers,
  params: Record<string, unknown>,
  client = makeClient("device-a", "conn-a"),
) {
  const respond = vi.fn();
  await chatQueueHandlers[method]({
    req: { id: `req-${method}`, type: "req", method, params },
    params,
    client,
    isWebchatConnect: () => true,
    respond,
    context: {
      chatAbortControllers: new Map(),
      dedupe: new Map(),
    } as never,
  });
  expect(respond).toHaveBeenCalledTimes(1);
  const [ok, payload, error] = respond.mock.calls[0];
  return { ok: ok as boolean, payload: payload as Record<string, unknown> | undefined, error };
}

describe("chat.queue.* RPCs", () => {
  let db: DatabaseSync;
  let service: ReturnType<typeof createSessionInputDeliveryService>;
  const sessionKey = "agent:main:webchat:rpc-contract";

  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    mocks.db = db;
    mocks.loadSessionEntry.mockReset().mockImplementation((key: string) => ({
      cfg: {},
      canonicalKey: key.trim(),
      storePath: "/tmp/test-sessions.json",
      entry: { sessionId: "session-rpc-1" },
    }));
    mocks.ensureAppendableSession.mockReset().mockResolvedValue({
      agentId: "main",
      sessionId: "session-rpc-1",
      filePath: "/tmp/nonexistent-transcript.jsonl",
      created: false,
      playerOneSessionVersion: 4,
    });
    mocks.requireChatAttachmentRefsAccess.mockReset().mockResolvedValue(undefined);
    mocks.abortStop.mockReset();

    const store = createSessionInputQueueStore(db);
    service = createSessionInputDeliveryService({
      store,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      hasPersisted: () => false,
      trySteer: () => false,
      runTurn: async () => {},
      appendFailureNotice: async () => {},
    });
    const gatewayAdapter: GatewayComposerQueueService = {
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
    setGatewayComposerQueueService(gatewayAdapter);
  });

  afterEach(() => {
    service.stop();
    clearGatewayComposerQueueService();
    mocks.db = null;
    db.close();
  });

  it("enforces operator.read on chat.queue.list and operator.write on all seven mutations", () => {
    expect(resolveRequiredOperatorScopeForMethod("chat.queue.list")).toBe(READ_SCOPE);
    for (const method of [
      "chat.queue.enqueue",
      "chat.queue.edit",
      "chat.queue.remove",
      "chat.queue.clear",
      "chat.queue.pause",
      "chat.queue.resume",
      "chat.queue.reorder",
    ]) {
      expect(resolveRequiredOperatorScopeForMethod(method)).toBe(WRITE_SCOPE);
    }
  });

  it("supports full lifecycle across devices with monotonic chat.queue pushes and duplicate_message_id refusal", async () => {
    const pushed: QueueSnapshot[] = [];
    const unsub = onComposerQueueChanged((snap) => pushed.push(snap));
    try {
      const initial = await callHandler("chat.queue.list", { sessionKey });
      expect(initial.ok).toBe(true);
      expect(initial.payload).toEqual({
        sessionKey,
        paused: false,
        pauseReason: null,
        revision: 0,
        items: [],
      });

      // Device A enqueues two messages.
      const enq1 = await callHandler(
        "chat.queue.enqueue",
        {
          sessionKey,
          idempotencyKey: "k-1",
          kind: "message",
          text: "First from device A",
          displayText: "First from device A",
        },
        makeClient("device-a", "conn-a"),
      );
      expect(enq1.ok).toBe(true);
      expect(enq1.payload?.ok).toBe(true);
      expect((enq1.payload?.item as { idempotencyKey: string } | undefined)?.idempotencyKey).toBe("k-1");
      expect((enq1.payload?.queue as QueueSnapshot | undefined)?.revision).toBe(1);

      // Duplicate idempotencyKey is refused with structured duplicate_message_id.
      const dup = await callHandler("chat.queue.enqueue", {
        sessionKey,
        idempotencyKey: "k-1",
        kind: "message",
        text: "First from device A",
      });
      expect(dup.ok).toBe(false);
      expect(dup.error).toEqual(
        expect.objectContaining({
          code: "INVALID_REQUEST",
          details: { reason: COMPOSER_QUEUE_DUPLICATE_REASON },
        }),
      );

      await callHandler("chat.queue.enqueue", {
        sessionKey,
        idempotencyKey: "k-2",
        kind: "message",
        text: "Second from device A",
      });

      // Device B edits, reorders, pauses, resumes, and removes items enqueued by Device A.
      const edit = await callHandler(
        "chat.queue.edit",
        {
          sessionKey,
          idempotencyKey: "k-1",
          text: "Edited from device B",
          displayText: "Edited from device B",
        },
        makeClient("device-b", "conn-b"),
      );
      expect(edit.ok).toBe(true);
      expect(edit.payload?.ok).toBe(true);
      expect((edit.payload?.item as { text: string } | undefined)?.text).toBe("Edited from device B");

      const reorder = await callHandler(
        "chat.queue.reorder",
        { sessionKey, orderedIds: ["k-2", "k-1"] },
        makeClient("device-b", "conn-b"),
      );
      expect(reorder.ok).toBe(true);
      expect((reorder.payload?.queue as QueueSnapshot | undefined)?.items.map((i) => i.idempotencyKey)).toEqual([
        "k-2",
        "k-1",
      ]);

      const pause = await callHandler("chat.queue.pause", { sessionKey }, makeClient("device-b", "conn-b"));
      expect(pause.ok).toBe(true);
      expect((pause.payload?.queue as QueueSnapshot | undefined)?.paused).toBe(true);
      expect((pause.payload?.queue as QueueSnapshot | undefined)?.pauseReason).toBe("user");

      const resume = await callHandler("chat.queue.resume", { sessionKey }, makeClient("device-b", "conn-b"));
      expect(resume.ok).toBe(true);
      expect((resume.payload?.queue as QueueSnapshot | undefined)?.paused).toBe(false);

      // Enqueue session-settings with unsetFields and remove it, verifying removedKind + removedPatch.
      await callHandler("chat.queue.enqueue", {
        sessionKey,
        idempotencyKey: "set-a",
        kind: "session-settings",
        patch: { model: "openai/gpt-5", thinkingLevel: "high" },
      });
      await callHandler("chat.queue.enqueue", {
        sessionKey,
        idempotencyKey: "set-b",
        kind: "session-settings",
        patch: { model: "anthropic/claude-opus-4-6" },
        unsetFields: ["thinkingLevel"],
      });
      const removeSet = await callHandler(
        "chat.queue.remove",
        { sessionKey, idempotencyKey: "set-a" },
        makeClient("device-b", "conn-b"),
      );
      expect(removeSet.ok).toBe(true);
      expect(removeSet.payload).toEqual(
        expect.objectContaining({
          cancelled: true,
          removedKind: "session-settings",
          removedPatch: { model: "anthropic/claude-opus-4-6" },
        }),
      );

      // Clear remaining waiting messages.
      const cleared = await callHandler("chat.queue.clear", { sessionKey }, makeClient("device-b", "conn-b"));
      expect(cleared.ok).toBe(true);
      expect(cleared.payload?.removedCount).toBe(2);
      expect((cleared.payload?.queue as QueueSnapshot | undefined)?.items).toEqual([]);

      // Re-enqueueing a previously removed/dropped idempotencyKey is still refused durably.
      const afterClearDup = await callHandler("chat.queue.enqueue", {
        sessionKey,
        idempotencyKey: "k-1",
        kind: "message",
        text: "Replay after clear",
      });
      expect(afterClearDup.ok).toBe(false);
      expect(afterClearDup.error).toEqual(
        expect.objectContaining({
          details: { reason: COMPOSER_QUEUE_DUPLICATE_REASON },
        }),
      );

      // Every broadcast carried strictly increasing revision.
      expect(pushed.length).toBeGreaterThanOrEqual(7);
      for (let i = 1; i < pushed.length; i += 1) {
        expect(pushed[i].revision).toBeGreaterThan(pushed[i - 1].revision);
      }
    } finally {
      unsub();
    }
  });

  it("handles /stop and typed stop immediately in chat.queue.enqueue without adding a queued row", async () => {
    const queueSnap = service.pauseComposerQueue({ sessionKey, pauseReason: "user" }).queue;
    mocks.abortStop.mockReturnValue({
      ok: true,
      aborted: true,
      runIds: ["run-active-1"],
      queue: queueSnap,
    });

    const stopRes = await callHandler("chat.queue.enqueue", {
      sessionKey,
      idempotencyKey: "stop-1",
      kind: "message",
      text: "/stop",
    });
    expect(stopRes.ok).toBe(true);
    expect(stopRes.payload).toEqual({
      ok: true,
      stopped: true,
      aborted: true,
      runIds: ["run-active-1"],
      queue: queueSnap,
    });
    expect(service.getComposerQueueSnapshot(sessionKey).items).toEqual([]);

    const typedStopRes = await callHandler("chat.queue.enqueue", {
      sessionKey,
      idempotencyKey: "stop-2",
      kind: "message",
      text: "stop",
    });
    expect(typedStopRes.ok).toBe(true);
    expect(typedStopRes.payload?.stopped).toBe(true);
    expect(mocks.abortStop).toHaveBeenCalledTimes(2);
  });

  it("queues non-stop /commands as non-steerable FIFO barriers", async () => {
    const res = await callHandler("chat.queue.enqueue", {
      sessionKey,
      idempotencyKey: "cmd-compact",
      kind: "message",
      text: "/compact",
    });
    expect(res.ok).toBe(true);
    const store = createSessionInputQueueStore(db);
    const row = store.findComposerItemByKey(sessionKey, "cmd-compact");
    expect(row).toBeDefined();
    expect(row?.steerModeColumn).toBe("defer");
    expect(row?.payload.steerMode).toBe("defer");
    expect(row?.payload.input.kind === "user" && row.payload.input.isSlashCommand).toBe(true);
  });

  it("enforces ADMIN_SCOPE, sessions.patch validation, scheduled-job fences, and webchat/agent guards on session-settings enqueue", async () => {
    // 1. Write-only caller without ADMIN_SCOPE is refused with nothing queued.
    const writeOnlyClient = makeClient("device-write", "conn-write", {
      scopes: [READ_SCOPE, WRITE_SCOPE],
      clientId: "player-one-control-ui",
    });
    const writeOnlyRes = await callHandler(
      "chat.queue.enqueue",
      {
        sessionKey,
        idempotencyKey: "set-write-only",
        kind: "session-settings",
        patch: { execSecurity: "full" },
      },
      writeOnlyClient,
    );
    expect(writeOnlyRes.ok).toBe(false);
    expect(writeOnlyRes.error).toEqual(
      expect.objectContaining({
        code: "INVALID_REQUEST",
        message: `missing scope: ${ADMIN_SCOPE}`,
      }),
    );

    // 2. Non-Control-UI webchat caller (even with ADMIN_SCOPE) is refused by rejectWebchatSessionMutation.
    const nonControlUiWebchat = makeClient("device-web", "conn-web", {
      scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
      clientId: "webchat",
    });
    const webchatRes = await callHandler(
      "chat.queue.enqueue",
      {
        sessionKey,
        idempotencyKey: "set-webchat",
        kind: "session-settings",
        patch: { model: "openai/gpt-5" },
      },
      nonControlUiWebchat,
    );
    expect(webchatRes.ok).toBe(false);
    expect(webchatRes.error).toEqual(
      expect.objectContaining({
        code: "INVALID_REQUEST",
        message: expect.stringContaining("webchat clients cannot patch sessions"),
      }),
    );

    // 3. scheduledJobMakers and scheduledJobs are refused in both patch and unsetFields.
    const makersRes = await callHandler("chat.queue.enqueue", {
      sessionKey,
      idempotencyKey: "set-makers",
      kind: "session-settings",
      patch: { scheduledJobMakers: ["job-1"] },
    });
    expect(makersRes.ok).toBe(false);
    expect(makersRes.error).toEqual(expect.objectContaining({ code: "INVALID_REQUEST" }));

    const jobsRes = await callHandler("chat.queue.enqueue", {
      sessionKey,
      idempotencyKey: "set-jobs",
      kind: "session-settings",
      patch: { scheduledJobs: ["job-1"] },
    });
    expect(jobsRes.ok).toBe(false);
    expect(jobsRes.error).toEqual(expect.objectContaining({ code: "INVALID_REQUEST" }));

    const unsetMakersRes = await callHandler("chat.queue.enqueue", {
      sessionKey,
      idempotencyKey: "set-unset-makers",
      kind: "session-settings",
      patch: {},
      unsetFields: ["scheduledJobMakers"],
    });
    expect(unsetMakersRes.ok).toBe(false);
    expect(unsetMakersRes.error).toEqual(expect.objectContaining({ code: "INVALID_REQUEST" }));

    // 3b. Who chose a pinned account is the spawn's to say: a queued patch may not state or clear it.
    for (const [idempotencyKey, extra] of [
      ["set-pin-source", { patch: { accountPinSource: "spawn" } }],
      ["unset-pin-source", { patch: {}, unsetFields: ["accountPinSource"] }],
    ] as const) {
      const res = await callHandler("chat.queue.enqueue", {
        sessionKey,
        idempotencyKey,
        kind: "session-settings",
        ...extra,
      });
      expect(res.ok).toBe(false);
      expect(res.error).toEqual(
        expect.objectContaining({ code: "INVALID_REQUEST", message: ACCOUNT_PIN_SOURCE_NOT_STATED }),
      );
    }

    // 4. Invalid SessionsPatchParams field is refused by validateSessionsPatchParams.
    const invalidPatchRes = await callHandler("chat.queue.enqueue", {
      sessionKey,
      idempotencyKey: "set-invalid",
      kind: "session-settings",
      patch: { unknownBogusField: true },
    });
    expect(invalidPatchRes.ok).toBe(false);
    expect(invalidPatchRes.error).toEqual(
      expect.objectContaining({
        code: "INVALID_REQUEST",
        message: expect.stringContaining("invalid session-settings patch"),
      }),
    );

    // 5. Unregistered agent session is refused by rejectUnregisteredAgentSession.
    const unregisteredRes = await callHandler("chat.queue.enqueue", {
      sessionKey: "agent:nonexistent-agent:main",
      idempotencyKey: "set-unregistered",
      kind: "session-settings",
      patch: { model: "openai/gpt-5" },
    });
    expect(unregisteredRes.ok).toBe(false);
    expect(unregisteredRes.error).toEqual(
      expect.objectContaining({
        code: "INVALID_REQUEST",
        message: expect.stringContaining("unknown agent id"),
      }),
    );

    // Nothing was queued across any of the refused calls.
    expect(service.getComposerQueueSnapshot(sessionKey).items).toEqual([]);
  });

  it("does not queue paperclip audio manifests for transcription while keeping voice-recorder audio preprocessing", async () => {
    const paperclipManifest = JSON.stringify([
      {
        workspaceId: "ws-main",
        path: "attachments/2026/dec/16/tone.webm",
        fileName: "tone.webm",
        mimeType: "audio/webm",
        size: 4096,
      },
    ]);
    const paperclipRes = await callHandler("chat.queue.enqueue", {
      sessionKey,
      idempotencyKey: "paperclip-audio-1",
      kind: "message",
      text: `R139-q2-voice: check clip\n\n<chat-attachments>${paperclipManifest}</chat-attachments>`,
      displayText: "R139-q2-voice: check clip",
    });
    expect(paperclipRes.ok).toBe(true);

    const store = createSessionInputQueueStore(db);
    const paperclipRow = store.findComposerItemByKey(sessionKey, "paperclip-audio-1");
    expect(paperclipRow).toBeDefined();
    expect(paperclipRow?.payload.input.kind).toBe("user");
    expect(
      paperclipRow?.payload.input.kind === "user" ? paperclipRow.payload.input.attachments : "wrong",
    ).toBeUndefined();

    const voiceRes = await callHandler("chat.queue.enqueue", {
      sessionKey,
      idempotencyKey: "voice-note-1",
      kind: "message",
      text: `<chat-attachments>${JSON.stringify([
        {
          workspaceId: "ws-main",
          path: "attachments/2026/dec/16/recording.webm",
          fileName: "recording.webm",
          mimeType: "audio/webm",
          size: 4096,
          origin: "voice-recorder",
        },
      ])}</chat-attachments>`,
      displayText: "Voice note",
      attachments: [
        {
          workspaceId: "ws-main",
          path: "attachments/2026/dec/16/recording.webm",
          fileName: "recording.webm",
          mimeType: "audio/webm",
          size: 4096,
          origin: "voice-recorder",
        },
      ],
    });
    expect(voiceRes.ok).toBe(true);
    const voiceRow = store.findComposerItemByKey(sessionKey, "voice-note-1");
    expect(voiceRow?.payload.input.kind === "user" ? voiceRow.payload.input.attachments : undefined).toEqual([
      expect.objectContaining({
        path: "attachments/2026/dec/16/recording.webm",
        mimeType: "audio/webm",
        origin: "voice-recorder",
      }),
    ]);

    // Also exercise delivery draining end-to-end: paperclip audio is neither
    // passed to preprocessComposerAudio nor pauses the queue, while the
    // voice-recorder ref still runs audio preprocessing.
    const preprocessedIds: string[] = [];
    const deliveredIds: string[] = [];
    const drainingService = createSessionInputDeliveryService({
      store,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      pollMs: 5_000,
      hasPersisted: () => false,
      preprocessComposerAudio: async (item) => {
        preprocessedIds.push(item.idempotencyKey);
        return { text: "transcribed voice note", displayText: "transcribed voice note" };
      },
      trySteer: () => false,
      runTurn: async (item) => {
        deliveredIds.push(item.idempotencyKey);
      },
      appendFailureNotice: async () => {},
    });
    try {
      drainingService.start();
      await drainingService.drainNow();
      await drainingService.waitForIdle();
      expect(preprocessedIds).toEqual(["voice-note-1"]);
      expect(deliveredIds).toEqual(["paperclip-audio-1", "voice-note-1"]);
      expect(drainingService.getComposerQueueSnapshot(sessionKey)).toMatchObject({
        paused: false,
        pauseReason: null,
        items: [],
      });
    } finally {
      drainingService.stop();
    }
  });

  it("requires an owner connection for chat.queue.pause and chat.queue.resume", async () => {
    const writeOnly = makeClient("device-write-only", "conn-write-only", { scopes: [READ_SCOPE, WRITE_SCOPE] });
    const nonOwnerApp = {
      connId: "conn-non-owner-app",
      connect: {
        role: "operator",
        scopes: [READ_SCOPE, WRITE_SCOPE],
        client: { id: "player-one-app", mode: "app" },
      },
      internal: {
        app: { source: "arc", name: "arc-live", title: "Live arc", mintedByOwner: false },
      },
    } as never;
    const ownerApp = {
      connId: "conn-owner-app",
      connect: {
        role: "operator",
        scopes: [READ_SCOPE, WRITE_SCOPE],
        client: { id: "player-one-app", mode: "app" },
      },
      internal: {
        app: { source: "arc", name: "arc-live", title: "Live arc", mintedByOwner: true },
      },
    } as never;

    for (const caller of [writeOnly, nonOwnerApp]) {
      const pauseRefused = await callHandler("chat.queue.pause", { sessionKey }, caller);
      expect(pauseRefused.ok).toBe(false);
      expect(pauseRefused.error).toMatchObject({ code: "INVALID_REQUEST", details: { code: "owner_only" } });
    }
    expect(service.getComposerQueueSnapshot(sessionKey).paused).toBe(false);

    // Owner pauses the queue; non-owner callers cannot resume it.
    const ownerPaused = await callHandler("chat.queue.pause", { sessionKey });
    expect(ownerPaused.ok).toBe(true);
    expect(service.getComposerQueueSnapshot(sessionKey).paused).toBe(true);

    for (const caller of [writeOnly, nonOwnerApp]) {
      const resumeRefused = await callHandler("chat.queue.resume", { sessionKey }, caller);
      expect(resumeRefused.ok).toBe(false);
      expect(resumeRefused.error).toMatchObject({ code: "INVALID_REQUEST", details: { code: "owner_only" } });
    }
    expect(service.getComposerQueueSnapshot(sessionKey).paused).toBe(true);

    // Owner-minted installation app is allowed.
    const appResumed = await callHandler("chat.queue.resume", { sessionKey }, ownerApp);
    expect(appResumed.ok).toBe(true);
    expect(service.getComposerQueueSnapshot(sessionKey).paused).toBe(false);
  });

  it("chat.queue.resume retries one failed message when idempotencyKey is given and all failed messages when omitted", async () => {
    const store = createSessionInputQueueStore(db);
    await callHandler("chat.queue.enqueue", {
      sessionKey,
      idempotencyKey: "failed-1",
      kind: "message",
      text: "First failed",
    });
    await callHandler("chat.queue.enqueue", {
      sessionKey,
      idempotencyKey: "failed-2",
      kind: "message",
      text: "Second failed",
    });
    const row1 = store.findComposerItemByKey(sessionKey, "failed-1");
    const row2 = store.findComposerItemByKey(sessionKey, "failed-2");
    expect(row1).toBeDefined();
    expect(row2).toBeDefined();
    store.updateComposerItemFields({
      deliveryId: row1!.deliveryId,
      sessionKey,
      deliveryIssue: "Rate limit reached",
    });
    store.updateComposerItemFields({
      deliveryId: row2!.deliveryId,
      sessionKey,
      deliveryIssue: "Rate limit reached",
    });

    const invalid = await callHandler("chat.queue.resume", { sessionKey, idempotencyKey: "" });
    expect(invalid.ok).toBe(false);

    const retryOne = await callHandler("chat.queue.resume", {
      sessionKey,
      idempotencyKey: "failed-2",
    });
    expect(retryOne.ok).toBe(true);
    expect(
      (retryOne.payload?.queue as QueueSnapshot | undefined)?.items.map((item) => [
        item.idempotencyKey,
        item.state,
        item.deliveryIssue,
      ]),
    ).toEqual([
      ["failed-1", "failed", "Rate limit reached"],
      ["failed-2", "queued", undefined],
    ]);

    const resumeAll = await callHandler("chat.queue.resume", { sessionKey });
    expect(resumeAll.ok).toBe(true);
    expect(
      (resumeAll.payload?.queue as QueueSnapshot | undefined)?.items.map((item) => [
        item.idempotencyKey,
        item.state,
        item.deliveryIssue,
      ]),
    ).toEqual([
      ["failed-1", "queued", undefined],
      ["failed-2", "queued", undefined],
    ]);
  });

  it("records operator participation on chat.queue.enqueue for the operator and owner apps, never for software, non-owner apps, or unauthenticated write-only devices", async () => {
    const readParticipation = (key: string) =>
      db.prepare("SELECT operator_id FROM session_operator_last WHERE session_key = ?").all(key) as Array<{
        operator_id: string;
      }>;

    const writeOnly = makeClient("device-write-only", "conn-write-only", { scopes: [READ_SCOPE, WRITE_SCOPE] });
    const nonOwnerApp = {
      connId: "conn-non-owner-app",
      connect: {
        role: "operator",
        scopes: [READ_SCOPE, WRITE_SCOPE],
        client: { id: "player-one-app", mode: "app" },
      },
      internal: { app: { source: "arc", name: "third-party", title: "Third Party", mintedByOwner: false } },
    } as never;
    const softwareCaller = {
      connId: "conn-software",
      connect: {
        role: "operator",
        scopes: [READ_SCOPE, WRITE_SCOPE],
        client: { id: "platform-caller", mode: "backend" },
      },
      internal: { platformCaller: { actor: "svc-bot" } },
    } as never;
    const ownerApp = {
      connId: "conn-owner-app",
      connect: {
        role: "operator",
        scopes: [READ_SCOPE, WRITE_SCOPE],
        client: { id: "player-one-app", mode: "app" },
      },
      internal: { app: { source: "arc", name: "arc-live", title: "Live arc", mintedByOwner: true } },
    } as never;

    const cases: Array<[string, never, boolean]> = [
      ["agent:main:webchat:part-write-only", writeOnly, false],
      ["agent:main:webchat:part-non-owner-app", nonOwnerApp, false],
      ["agent:main:webchat:part-software", softwareCaller, false],
      ["agent:main:webchat:part-owner", makeClient("device-owner", "conn-owner"), true],
      ["agent:main:webchat:part-owner-app", ownerApp, true],
    ];
    for (const [key, caller, expectedRecorded] of cases) {
      const res = await callHandler(
        "chat.queue.enqueue",
        { sessionKey: key, idempotencyKey: `idem-${key}`, kind: "message", text: "waiting hello" },
        caller,
      );
      expect(res.ok).toBe(true);
      expect(readParticipation(key).length > 0).toBe(expectedRecorded);
    }
  });

  it("leaves session_operator_last untouched when chat.queue.enqueue queues a message in a chat that already has messages", async () => {
    const earlier = "2026-12-29T00:00:00.000Z";
    const withPriorKey = "agent:main:webchat:existing-with-prior";
    const withoutPriorKey = "agent:main:webchat:existing-without-prior";
    for (const [key, count] of [
      [withPriorKey, 1],
      [withoutPriorKey, 2],
    ] as const) {
      db.prepare(
        `INSERT INTO session_index (sessionKey, sessionId, agentId, messageCount, createdAt, updatedAt)
         VALUES (?, ?, 'main', ?, ?, ?)`,
      ).run(key, `sid-${key}`, count, earlier, earlier);
    }
    db.prepare(
      `INSERT INTO session_operator_last (operator_id, session_key, last_at, project_id, agent_id)
       VALUES ('owner-1', ?, ?, 'default', 'main')`,
    ).run(withPriorKey, earlier);

    const owner = makeClient("device-owner", "conn-owner");
    for (const key of [withPriorKey, withoutPriorKey]) {
      const res = await callHandler(
        "chat.queue.enqueue",
        { sessionKey: key, idempotencyKey: `idem-${key}`, kind: "message", text: "queued follow-up" },
        owner,
      );
      expect(res.ok).toBe(true);
    }

    const readRows = (key: string) =>
      (
        db.prepare("SELECT operator_id, last_at FROM session_operator_last WHERE session_key = ?").all(key) as Array<{
          operator_id: string;
          last_at: string;
        }>
      ).map((row) => [row.operator_id, row.last_at]);
    expect(readRows(withPriorKey)).toEqual([["owner-1", earlier]]);
    expect(readRows(withoutPriorKey)).toEqual([]);
  });
});
