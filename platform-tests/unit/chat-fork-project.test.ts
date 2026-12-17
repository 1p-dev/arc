import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  appendTranscriptMessage: vi.fn(),
  appendAttachmentManifestToText: vi.fn((text: string) => text),
  cancelDelivery: vi.fn(),
  deliveryStatus: vi.fn(),
  deliverSessionInput: vi.fn(),
  ensureAppendableSession: vi.fn(),
  emitSessionIndexUpdated: vi.fn(),
  extractAttachmentManifestFromText: vi.fn(
    (text: string) => ({ text, attachments: [] as Array<Record<string, unknown>> }),
  ),
  requireChatAttachmentRefsAccess: vi.fn(async () => undefined),
  transcribeAudioAttachmentRefs: vi.fn(async () => [] as string[]),
  appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true })),
  findDuplicateClientMessageId: vi.fn(async () => undefined),
  recordAcceptedClientMessageIds: vi.fn(),
}));

// Chunk 09 series B re-aim: the three chat methods are core runtime handlers
// now, so every double names the module the handler imports. Left at the seam
// they would all have gone inert and the real modules would have run.
vi.mock("../../runtime/src/sessions/transcript-append.js", () => ({
  appendTranscriptMessage: mocks.appendTranscriptMessage,
}));

vi.mock("../../runtime/src/gateway/system-entry.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  appendSystemEntryInSessionLane: mocks.appendSystemEntryInSessionLane,
}));

vi.mock("../../runtime/src/sessions/chat-attachment-manifest.js", () => ({
  appendAttachmentManifestToText: mocks.appendAttachmentManifestToText,
  buildAppendedTranscriptMessage: vi.fn(),
  ensureAppendableSession: mocks.ensureAppendableSession,
  extractAttachmentManifestFromText: mocks.extractAttachmentManifestFromText,
  requireChatAttachmentRefsAccess: mocks.requireChatAttachmentRefsAccess,
  transcribeAudioAttachmentRefs: mocks.transcribeAudioAttachmentRefs,
}));

vi.mock("../../runtime/src/sessions/surface-presence.js", () => ({
  // A bare factory, not importOriginal: the real module reaches the runtime's
  // system-entry writer and, through it, the channel extensions, which the
  // plugin test lane cannot resolve. So every export is named here with an
  // inert default and the cases below override what they need.
  attachSurface: vi.fn(),
  refreshSurface: vi.fn(),
  detachSurface: vi.fn(),
  getActiveSurfaces: vi.fn(() => []),
  recordSurfaceChange: vi.fn(),
  buildSurfaceContext: vi.fn(() => undefined),
  RPC_ATTACHABLE_SURFACES: new Set(["webchat", "site-assist", "sidekick", "forge"]),
  hasDynamicSurface: vi.fn(() => false),
  hasReadingSurface: vi.fn(() => false),
}));

vi.mock("../../runtime/src/infra/domain-events/publishers.js", async (importOriginal) => ({
  // importOriginal plus overrides: the publishers module carries the whole
  // event surface, and a factory naming only what this file stubs would blank
  // the rest for every other importer in the graph.
  ...(await importOriginal<Record<string, unknown>>()),
  emitSessionIndexUpdated: mocks.emitSessionIndexUpdated,
}));

vi.mock("../../runtime/src/gateway/server-methods/client-message-idempotency.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  findDuplicateClientMessageId: mocks.findDuplicateClientMessageId,
  recordAcceptedClientMessageIds: mocks.recordAcceptedClientMessageIds,
}));

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { chatAppendHandlers } from "../../runtime/src/gateway/server-methods/chat-append.js";
import {
  clearGatewaySessionInputRuntime,
  setGatewaySessionInputRuntime,
} from "../../runtime/src/plugins/runtime/index.js";

let directory: string;

beforeEach(() => {
  // The core handler resolves the durable queue through the process-global the
  // gateway fills at boot, which is the same object `api.runtime.sessionInput`
  // used to hand the plugin registration.
  setGatewaySessionInputRuntime({
    cancel: mocks.cancelDelivery,
    deliveryStatus: mocks.deliveryStatus,
    deliver: mocks.deliverSessionInput,
  } as never);
  directory = mkdtempSync(join(tmpdir(), "chat-fork-project-"));
  setDbPathForTests(join(directory, "orchestration.db"));
  mocks.appendTranscriptMessage.mockReset();
  mocks.appendAttachmentManifestToText.mockReset();
  mocks.appendAttachmentManifestToText.mockImplementation((text: string) => text);
  mocks.cancelDelivery.mockReset();
  mocks.deliveryStatus.mockReset();
  mocks.deliverSessionInput.mockReset();
  mocks.ensureAppendableSession.mockReset();
  mocks.emitSessionIndexUpdated.mockClear();
  mocks.extractAttachmentManifestFromText.mockReset();
  mocks.extractAttachmentManifestFromText.mockImplementation((text: string) => ({
    text,
    attachments: [],
  }));
  mocks.requireChatAttachmentRefsAccess.mockReset();
  mocks.requireChatAttachmentRefsAccess.mockResolvedValue(undefined);
  mocks.transcribeAudioAttachmentRefs.mockReset();
  mocks.transcribeAudioAttachmentRefs.mockResolvedValue([]);
  mocks.appendSystemEntryInSessionLane.mockClear();
  mocks.findDuplicateClientMessageId.mockReset();
  mocks.findDuplicateClientMessageId.mockResolvedValue(undefined);
  mocks.recordAcceptedClientMessageIds.mockReset();
});

afterEach(() => {
  clearGatewaySessionInputRuntime();
  closeDb();
  setDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

/**
 * The runtime request context each core handler is given. Injected by the
 * wrapper rather than written into every call site, so the cases below are
 * byte-identical to the ones that drove the plugin registration.
 */
const logGateway = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

function withGatewayContext(
  handler: (request: any) => Promise<void>,
): (request: any) => Promise<void> {
  return (request: any) => handler({ context: { logGateway }, ...request });
}

function appendHandler(): (request: any) => Promise<void> {
  return withGatewayContext((chatAppendHandlers as Record<string, any>)["chat.appendMessage"]);
}

function deliveryStatusHandler(): (request: any) => Promise<void> {
  return withGatewayContext((chatAppendHandlers as Record<string, any>)["chat.deliveryStatus"]);
}

function deliveryCancelHandler(): (request: any) => Promise<void> {
  return withGatewayContext((chatAppendHandlers as Record<string, any>)["chat.deliveryCancel"]);
}

describe("chat.deliveryStatus reconciliation", () => {
  it("queries the durable delivery by its exact chat and caller identity", async () => {
    mocks.deliveryStatus.mockResolvedValue({
      status: "queued",
      deliveryId: "voice-delivery-id",
      attempts: 1,
      lastError: "gateway restarted",
    });

    let response: { ok: boolean; payload: any } | undefined;
    await deliveryStatusHandler()({
      params: {
        sessionKey: " agent:main:aa:voice-chat ",
        idempotencyKey: " audio-chunk:final ",
      },
      respond: (ok: boolean, payload: any) => {
        response = { ok, payload };
      },
    });

    expect(mocks.deliveryStatus).toHaveBeenCalledWith({
      sessionKey: "agent:main:aa:voice-chat",
      idempotencyKey: "audio-chunk:final",
    });
    expect(response).toEqual({
      ok: true,
      payload: {
        status: "queued",
        deliveryId: "voice-delivery-id",
        attempts: 1,
        lastError: "gateway restarted",
      },
    });
  });

  it("rejects an unscoped status query before calling the runtime", async () => {
    let response: { ok: boolean; payload: any } | undefined;
    await deliveryStatusHandler()({
      params: { sessionKey: "agent:main:aa:voice-chat" },
      respond: (ok: boolean, payload: any) => {
        response = { ok, payload };
      },
    });

    expect(mocks.deliveryStatus).not.toHaveBeenCalled();
    expect(response).toEqual({
      ok: false,
      payload: {
        error: "invalid_params",
        message: "sessionKey and idempotencyKey are required",
      },
    });
  });
});

describe("chat.deliveryCancel", () => {
  it("returns the durable cancellation receipt for the exact caller identity", async () => {
    mocks.cancelDelivery.mockResolvedValue({
      cancelled: true,
      deliveryId: "audio-delivery-id",
    });

    let response: { ok: boolean; payload: any } | undefined;
    await deliveryCancelHandler()({
      params: {
        sessionKey: " agent:main:aa:audio-chat ",
        idempotencyKey: " audio-upload:message-1 ",
      },
      respond: (ok: boolean, payload: any) => {
        response = { ok, payload };
      },
    });

    expect(mocks.cancelDelivery).toHaveBeenCalledWith({
      sessionKey: "agent:main:aa:audio-chat",
      idempotencyKey: "audio-upload:message-1",
    });
    expect(response).toEqual({
      ok: true,
      payload: {
        cancelled: true,
        deliveryId: "audio-delivery-id",
      },
    });
  });

  it("rejects an unscoped cancellation before calling the runtime", async () => {
    let response: { ok: boolean; payload: any } | undefined;
    await deliveryCancelHandler()({
      params: { sessionKey: "agent:main:aa:audio-chat" },
      respond: (ok: boolean, payload: any) => {
        response = { ok, payload };
      },
    });

    expect(mocks.cancelDelivery).not.toHaveBeenCalled();
    expect(response).toEqual({
      ok: false,
      payload: {
        error: "invalid_params",
        message: "sessionKey and idempotencyKey are required",
      },
    });
  });
});

describe("chat.appendMessage persistence failure", () => {
  it("fails instead of acknowledging an append that was not persisted", async () => {
    mocks.ensureAppendableSession.mockResolvedValue({
      agentId: "main",
      sessionId: "header-only-session",
      filePath: join(directory, "header-only.jsonl"),
      created: true,
      playerOneSessionVersion: 1,
    });
    mocks.appendTranscriptMessage.mockImplementation(() => {
      throw new Error("Transcript append was not persisted: message-id");
    });

    let response: { ok: boolean; payload: any } | undefined;
    await appendHandler()({
      params: {
        sessionKey: "agent:main:aa:voice-chat",
        message: "Voice transcript",
        role: "user",
      },
      respond: (ok: boolean, payload: any) => {
        response = { ok, payload };
      },
    });

    expect(response).toEqual({
      ok: false,
      payload: {
        error: "append_failed",
        message: "Transcript append was not persisted: message-id",
      },
    });
    expect(mocks.emitSessionIndexUpdated).not.toHaveBeenCalled();
  });

  it("delivers the final streaming chunk as one durable agent turn", async () => {
    mocks.ensureAppendableSession.mockResolvedValue({
      agentId: "main",
      sessionId: "header-only-session",
      filePath: join(directory, "header-only.jsonl"),
      created: true,
      playerOneSessionVersion: 1,
    });
    mocks.deliverSessionInput.mockResolvedValue({
      deliveryId: "voice-delivery-id",
      status: "queued",
    });

    let response: { ok: boolean; payload: any } | undefined;
    await appendHandler()({
      params: {
        sessionKey: "agent:main:aa:voice-chat",
        message: "Final voice transcript",
        role: "user",
        idempotencyKey: "audio-chunk:final",
        startTurn: true,
        sessionOverrides: {
          model: "openai/gpt-5.2",
          thinkingLevel: "high",
          fastMode: true,
        },
      },
      respond: (ok: boolean, payload: any) => {
        response = { ok, payload };
      },
    });

    expect(mocks.deliverSessionInput).toHaveBeenCalledWith({
      sessionKey: "agent:main:aa:voice-chat",
      idempotencyKey: "audio-chunk:final",
      input: {
        kind: "user",
        text: "Final voice transcript",
        inlineTextBytes: Buffer.byteLength("Final voice transcript", "utf8"),
        sessionOverrides: {
          model: "openai/gpt-5.2",
          thinkingLevel: "high",
          fastMode: true,
        },
      },
      steerMode: "defer",
    });
    expect(mocks.appendTranscriptMessage).not.toHaveBeenCalled();
    expect(response).toEqual({
      ok: true,
      payload: {
        ok: true,
        deliveryId: "voice-delivery-id",
        deliveryStatus: "queued",
        sessionId: "header-only-session",
        createdSession: true,
      },
    });
  });

  it("forwards generic audio and mixed image references without plugin media processing", async () => {
    const attachments = [
      {
        workspaceId: "agent-workspace-main",
        path: "attachments/audio/interview.m4a",
        fileName: "interview.m4a",
        mimeType: "audio/mp4",
        size: 140_000_000,
      },
      {
        workspaceId: "agent-workspace-main",
        path: "attachments/images/notes.png",
        fileName: "notes.png",
        mimeType: "image/png",
        size: 1_024,
      },
    ];
    const message = `Please compare the recording with the image.\n\n<chat-attachments>${JSON.stringify(attachments)}</chat-attachments>`;
    mocks.extractAttachmentManifestFromText.mockReturnValueOnce({
      text: "Please compare the recording with the image.",
      attachments,
    });
    mocks.ensureAppendableSession.mockResolvedValue({
      agentId: "main",
      sessionId: "audio-session",
      filePath: join(directory, "audio.jsonl"),
      created: false,
      playerOneSessionVersion: 1,
    });
    mocks.deliverSessionInput.mockResolvedValue({
      deliveryId: "audio-delivery-id",
      status: "queued",
    });

    let response: { ok: boolean; payload: any } | undefined;
    await appendHandler()({
      params: {
        sessionKey: "agent:main:aa:audio-chat",
        message,
        displayText: "Please compare the recording with the image.",
        role: "user",
        idempotencyKey: "audio-upload:message-1",
        startTurn: true,
        extraSystemPrompt: "Use the open comparison panel as context.",
        sessionOverrides: { thinkingLevel: "high" },
      },
      respond: (ok: boolean, payload: any) => {
        response = { ok, payload };
      },
    });

    expect(mocks.requireChatAttachmentRefsAccess).toHaveBeenCalledWith(attachments, {
      agentId: "main",
      sessionKey: "agent:main:aa:audio-chat",
    });
    expect(mocks.transcribeAudioAttachmentRefs).not.toHaveBeenCalled();
    expect(mocks.deliverSessionInput).toHaveBeenCalledWith({
      sessionKey: "agent:main:aa:audio-chat",
      idempotencyKey: "audio-upload:message-1",
      input: {
        kind: "user",
        text: message,
        inlineTextBytes: Buffer.byteLength(
          "Please compare the recording with the image.",
          "utf8",
        ),
        attachments,
        extraSystemPrompt: "Use the open comparison panel as context.",
        sessionOverrides: { thinkingLevel: "high" },
      },
      steerMode: "defer",
    });
    expect(response).toEqual({
      ok: true,
      payload: {
        ok: true,
        deliveryId: "audio-delivery-id",
        deliveryStatus: "queued",
        sessionId: "audio-session",
        createdSession: false,
      },
    });
  });

  it("keeps a voice note's origin when it is queued beside an uploaded audio file", async () => {
    const upload = {
      workspaceId: "agent-workspace-main",
      path: "attachments/audio/interview.m4a",
      fileName: "interview.m4a",
      mimeType: "audio/mp4",
      size: 140_000_000,
    };
    const voice = {
      workspaceId: "agent-workspace-main",
      path: "attachments/audio/voice.webm",
      fileName: "voice.webm",
      mimeType: "audio/webm",
      size: 4_096,
      origin: "voice-recorder" as const,
    };
    const message = `[Audio message]\n\n<chat-attachments>${JSON.stringify([upload, voice])}</chat-attachments>`;
    mocks.extractAttachmentManifestFromText.mockReturnValueOnce({
      text: "[Audio message]",
      attachments: [upload, voice],
    });
    mocks.ensureAppendableSession.mockResolvedValue({
      agentId: "main",
      sessionId: "audio-session",
      filePath: join(directory, "audio.jsonl"),
      created: false,
      playerOneSessionVersion: 1,
    });
    mocks.deliverSessionInput.mockResolvedValue({ deliveryId: "mixed-delivery-id", status: "queued" });

    await appendHandler()({
      params: {
        sessionKey: "agent:main:aa:audio-chat",
        message,
        role: "user",
        idempotencyKey: "audio-upload:mixed",
        startTurn: true,
      },
      respond: vi.fn(),
    });

    expect(mocks.transcribeAudioAttachmentRefs).not.toHaveBeenCalled();
    expect(mocks.deliverSessionInput.mock.calls[0]?.[0].input.attachments).toEqual([upload, voice]);
  });

  it("rejects inaccessible generic attachment references before queueing", async () => {
    const attachment = {
      workspaceId: "another-agent-workspace",
      path: "attachments/audio/private.m4a",
      fileName: "private.m4a",
      mimeType: "audio/mp4",
      size: 2_048,
    };
    const message = `<chat-attachments>${JSON.stringify([attachment])}</chat-attachments>`;
    mocks.extractAttachmentManifestFromText.mockReturnValueOnce({
      text: "",
      attachments: [attachment],
    });
    mocks.ensureAppendableSession.mockResolvedValue({
      agentId: "main",
      sessionId: "audio-session",
      filePath: join(directory, "audio.jsonl"),
      created: false,
      playerOneSessionVersion: 1,
    });
    mocks.requireChatAttachmentRefsAccess.mockRejectedValueOnce(
      new Error("workspace_not_found_or_inaccessible"),
    );

    let response: { ok: boolean; payload: any } | undefined;
    await appendHandler()({
      params: {
        sessionKey: "agent:main:aa:audio-chat",
        message,
        role: "user",
        idempotencyKey: "audio-upload:denied",
        startTurn: true,
      },
      respond: (ok: boolean, payload: any) => {
        response = { ok, payload };
      },
    });

    expect(mocks.transcribeAudioAttachmentRefs).not.toHaveBeenCalled();
    expect(mocks.deliverSessionInput).not.toHaveBeenCalled();
    expect(response).toEqual({
      ok: false,
      payload: {
        error: "append_failed",
        message: "workspace_not_found_or_inaccessible",
      },
    });
  });

  it("keeps voice-recorder audio on synchronous plugin transcription", async () => {
    const attachment = {
      workspaceId: "agent-workspace-main",
      path: "attachments/audio/voice.webm",
      fileName: "voice.webm",
      mimeType: "audio/webm",
      size: 4_096,
      origin: "voice-recorder" as const,
    };
    const message = `[Audio message]\n\n<chat-attachments>${JSON.stringify([attachment])}</chat-attachments>`;
    mocks.extractAttachmentManifestFromText.mockReturnValueOnce({
      text: "[Audio message]",
      attachments: [attachment],
    });
    mocks.ensureAppendableSession.mockResolvedValue({
      agentId: "main",
      sessionId: "voice-session",
      filePath: join(directory, "voice.jsonl"),
      created: false,
      playerOneSessionVersion: 1,
    });
    mocks.transcribeAudioAttachmentRefs.mockResolvedValueOnce(["Recorded words"]);
    mocks.appendAttachmentManifestToText.mockReturnValueOnce("Recorded words with manifest");
    mocks.deliverSessionInput.mockResolvedValue({
      deliveryId: "voice-delivery-id",
      status: "queued",
    });

    await appendHandler()({
      params: {
        sessionKey: "agent:main:aa:voice-chat",
        message,
        role: "user",
        idempotencyKey: "voice-note:message-1",
        startTurn: true,
      },
      respond: vi.fn(),
    });

    expect(mocks.requireChatAttachmentRefsAccess).not.toHaveBeenCalled();
    // `config` was the plugin's `api.config ?? {}` -- the snapshot taken when the
    // plugin was loaded -- and is a live `loadConfig()` now, which is what
    // `chat.send` already passes to the same transcriber. What the case is about
    // is the agent the clip is resolved for, so that is what it asserts.
    // The chat goes with the agent: whether the operator is the one speaking
    // decides the language the clip is transcribed in.
    expect(mocks.transcribeAudioAttachmentRefs).toHaveBeenCalledWith(
      [attachment],
      expect.objectContaining({ agentId: "main", sessionKey: "agent:main:aa:voice-chat", logger: expect.any(Object) }),
    );
    expect(mocks.deliverSessionInput).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          text: "Recorded words with manifest",
        }),
      }),
    );
    expect(mocks.deliverSessionInput.mock.calls[0]?.[0].input).not.toHaveProperty("attachments");
  });

  it("counts malformed attachment blocks as inline text even beside a valid block", async () => {
    const attachment = {
      workspaceId: "workspace-1",
      path: "uploads/voice.webm",
      fileName: "voice.webm",
      mimeType: "audio/webm",
      size: 42,
    };
    const validManifest = `<chat-attachments>${JSON.stringify([attachment])}</chat-attachments>`;
    const malformedManifest = `<chat-attachments>${"x".repeat(30_721)}</chat-attachments>`;
    const message = `Voice note\n\n${validManifest}\n\n${malformedManifest}`;
    mocks.extractAttachmentManifestFromText.mockReturnValueOnce({
      text: "Voice note",
      attachments: [attachment],
    });
    mocks.ensureAppendableSession.mockResolvedValue({
      agentId: "main",
      sessionId: "existing-session",
      filePath: join(directory, "existing.jsonl"),
      created: false,
      playerOneSessionVersion: 1,
    });

    let response: { ok: boolean; payload: any } | undefined;
    await appendHandler()({
      params: {
        sessionKey: "agent:main:aa:voice-chat",
        message,
        role: "user",
        idempotencyKey: "audio-chunk:oversized-malformed",
        startTurn: true,
      },
      respond: (ok: boolean, payload: any) => {
        response = { ok, payload };
      },
    });

    expect(mocks.deliverSessionInput).not.toHaveBeenCalled();
    expect(mocks.appendTranscriptMessage).not.toHaveBeenCalled();
    expect(mocks.appendSystemEntryInSessionLane).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:aa:voice-chat",
        type: "inline-user-turn-rejected",
        data: expect.objectContaining({
          attemptedBytes: expect.any(Number),
          limitBytes: 30_720,
        }),
      }),
    );
    expect(response).toEqual({
      ok: false,
      payload: expect.objectContaining({
        error: "inline_user_turn_rejected",
        details: expect.objectContaining({
          inlineUserTurnRejected: true,
          limitBytes: 30_720,
        }),
      }),
    });
  });

  it("acknowledges a dropped durable receipt so the client can reconcile it", async () => {
    mocks.ensureAppendableSession.mockResolvedValue({
      agentId: "main",
      sessionId: "existing-session",
      filePath: join(directory, "existing.jsonl"),
      created: false,
      playerOneSessionVersion: 1,
    });
    mocks.deliverSessionInput.mockResolvedValue({
      deliveryId: "dropped-delivery-id",
      status: "dropped",
    });

    let response: { ok: boolean; payload: any } | undefined;
    await appendHandler()({
      params: {
        sessionKey: "agent:main:aa:voice-chat",
        message: "Recovered voice transcript",
        role: "user",
        idempotencyKey: "audio-chunk:recovered",
        startTurn: true,
      },
      respond: (ok: boolean, payload: any) => {
        response = { ok, payload };
      },
    });

    expect(mocks.appendTranscriptMessage).not.toHaveBeenCalled();
    expect(response).toEqual({
      ok: true,
      payload: {
        ok: true,
        deliveryId: "dropped-delivery-id",
        deliveryStatus: "dropped",
        sessionId: "existing-session",
        createdSession: false,
      },
    });
  });

  it("rejects unsupported session overrides before creating or queueing a turn", async () => {
    let response: { ok: boolean; payload: any } | undefined;
    await appendHandler()({
      params: {
        sessionKey: "agent:main:aa:voice-chat",
        message: "Final voice transcript",
        role: "user",
        idempotencyKey: "audio-chunk:invalid-overrides",
        startTurn: true,
        sessionOverrides: { model: "openai/gpt-5.2", systemPrompt: "unsafe" },
      },
      respond: (ok: boolean, payload: any) => {
        response = { ok, payload };
      },
    });

    expect(response).toEqual({
      ok: false,
      payload: {
        error: "invalid_params",
        message: "sessionOverrides contains an unsupported field: systemPrompt",
      },
    });
    expect(mocks.ensureAppendableSession).not.toHaveBeenCalled();
    expect(mocks.deliverSessionInput).not.toHaveBeenCalled();
  });
});
