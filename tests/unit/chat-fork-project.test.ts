import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  appendTranscriptMessage: vi.fn(),
  deliveryStatus: vi.fn(),
  deliverSessionInput: vi.fn(),
  ensureAppendableSession: vi.fn(),
  emitSessionIndexUpdated: vi.fn(),
  extractAttachmentManifestFromText: vi.fn((text: string) => ({ text, attachments: [] })),
  appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true })),
}));

vi.mock("openclaw/plugin-sdk/session-transcript", () => ({
  appendTranscriptMessage: mocks.appendTranscriptMessage,
}));

vi.mock("openclaw/plugin-sdk/system-entry", () => ({
  appendSystemEntryInSessionLane: mocks.appendSystemEntryInSessionLane,
}));

vi.mock("../../plugin/src/chat-attachments.js", () => ({
  appendAttachmentManifestToText: vi.fn((text: string) => text),
  buildAppendedTranscriptMessage: vi.fn(),
  ensureAppendableSession: mocks.ensureAppendableSession,
  extractAttachmentManifestFromText: mocks.extractAttachmentManifestFromText,
  transcribeAudioAttachmentRefs: vi.fn(async () => []),
}));

vi.mock("../../plugin/src/surface-presence.js", () => ({
  hasDynamicSurface: vi.fn(() => false),
}));

vi.mock("../../plugin/src/events/publishers.js", () => ({
  emitSessionIndexUpdated: mocks.emitSessionIndexUpdated,
}));

import { closeDb, setDbPathForTests } from "../../plugin/src/db.js";
import { registerChatRpcs } from "../../plugin/src/rpc/chat.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "chat-fork-project-"));
  setDbPathForTests(join(directory, "orchestration.db"));
  mocks.appendTranscriptMessage.mockReset();
  mocks.deliveryStatus.mockReset();
  mocks.deliverSessionInput.mockReset();
  mocks.ensureAppendableSession.mockReset();
  mocks.emitSessionIndexUpdated.mockClear();
  mocks.extractAttachmentManifestFromText.mockReset();
  mocks.extractAttachmentManifestFromText.mockImplementation((text: string) => ({
    text,
    attachments: [],
  }));
  mocks.appendSystemEntryInSessionLane.mockClear();
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function appendHandler(): (request: any) => Promise<void> {
  const methods = new Map<string, (request: any) => Promise<void>>();
  registerChatRpcs({
    registerGatewayMethod(name: string, handler: (request: any) => Promise<void>) {
      methods.set(name, handler);
    },
    config: {},
    logger: { warn: vi.fn() },
    runtime: {
      sessionInput: {
        deliveryStatus: mocks.deliveryStatus,
        deliver: mocks.deliverSessionInput,
      },
    },
  } as any);
  return methods.get("chat.appendMessage")!;
}

function deliveryStatusHandler(): (request: any) => Promise<void> {
  const methods = new Map<string, (request: any) => Promise<void>>();
  registerChatRpcs({
    registerGatewayMethod(name: string, handler: (request: any) => Promise<void>) {
      methods.set(name, handler);
    },
    config: {},
    logger: { warn: vi.fn() },
    runtime: {
      sessionInput: {
        deliveryStatus: mocks.deliveryStatus,
        deliver: mocks.deliverSessionInput,
      },
    },
  } as any);
  return methods.get("chat.deliveryStatus")!;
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

describe("chat.appendMessage persistence failure", () => {
  it("fails instead of acknowledging an append that was not persisted", async () => {
    mocks.ensureAppendableSession.mockResolvedValue({
      agentId: "main",
      sessionId: "header-only-session",
      filePath: join(directory, "header-only.jsonl"),
      created: true,
      easySessionVersion: 1,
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
      easySessionVersion: 1,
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
      easySessionVersion: 1,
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
      easySessionVersion: 1,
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
