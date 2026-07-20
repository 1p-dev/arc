import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  appendTranscriptMessage: vi.fn(),
  deliverSessionInput: vi.fn(),
  ensureAppendableSession: vi.fn(),
  sessionStoreUpsert: vi.fn(async () => undefined),
  extractCoherentPath: vi.fn(),
  writeRangesFromSource: vi.fn(async () => undefined),
  emitSessionIndexUpdated: vi.fn(),
  getStateDir: vi.fn(),
  loadSessionMeta: vi.fn(),
  resolveSessionFile: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/session-transcript", () => ({
  appendTranscriptMessage: mocks.appendTranscriptMessage,
  CURRENT_EASY_SESSION_VERSION: 1,
}));

vi.mock("openclaw/plugin-sdk/config-runtime", () => ({
  SessionStore: { upsert: mocks.sessionStoreUpsert },
}));

vi.mock("../../plugin/src/transcript-tree.js", () => ({
  applyDeletePlan: vi.fn(),
  extractCoherentPath: mocks.extractCoherentPath,
  indexTranscript: vi.fn(),
  planDelete: vi.fn(),
  writeHeaderOnly: vi.fn(),
  writeRangesFromSource: mocks.writeRangesFromSource,
}));

vi.mock("../../plugin/src/chat-attachments.js", () => ({
  appendAttachmentManifestToText: vi.fn((text: string) => text),
  buildAppendedTranscriptMessage: vi.fn(),
  ensureAppendableSession: mocks.ensureAppendableSession,
  extractAttachmentManifestFromText: vi.fn(() => ({ text: "", attachments: [] })),
  transcribeAudioAttachmentRefs: vi.fn(async () => []),
}));

vi.mock("../../plugin/src/surface-presence.js", () => ({
  hasDynamicSurface: vi.fn(() => false),
}));

vi.mock("../../plugin/src/events/publishers.js", () => ({
  emitSessionIndexUpdated: mocks.emitSessionIndexUpdated,
}));

vi.mock("../../plugin/src/tools/debug-utils.js", () => ({
  getStateDir: mocks.getStateDir,
  loadSessionMeta: mocks.loadSessionMeta,
  parseAgentIdFromKey: vi.fn((sessionKey: string) => sessionKey.split(":")[1] ?? null),
  resolveSessionFile: mocks.resolveSessionFile,
}));

import {
  closeEasyDb,
  setEasyDbPathForTests,
} from "../../easyclaw/src/easy-db/database.js";
import {
  DEFAULT_PROJECT_ID,
  closeDb,
  getDb,
  setDbPathForTests,
} from "../../plugin/src/db.js";
import {
  createProject,
  getSessionProjectId,
} from "../../plugin/src/projects.js";
import { registerChatRpcs } from "../../plugin/src/rpc/chat.js";
import {
  sessionIndexGet,
  sessionIndexList,
  sessionIndexOnStart,
  sessionIndexSetProjectId,
  sessionIndexSetTitle,
} from "../../plugin/src/session-index.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "chat-fork-project-"));
  setEasyDbPathForTests(join(directory, "easy.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  mocks.getStateDir.mockReturnValue(directory);
  mocks.loadSessionMeta.mockResolvedValue({
    sessionId: "source-session-id",
    label: "Source chat",
  });
  mocks.resolveSessionFile.mockResolvedValue(join(directory, "source.jsonl"));
  mocks.extractCoherentPath.mockResolvedValue({
    header: { type: "session", version: 3, id: "source-session-id" },
    targetFound: true,
    reachedRoot: true,
    pathRanges: [{ start: 1, end: 2 }],
    messageCount: 2,
    totalMessageCount: 2,
  });
  mocks.sessionStoreUpsert.mockClear();
  mocks.appendTranscriptMessage.mockReset();
  mocks.deliverSessionInput.mockReset();
  mocks.ensureAppendableSession.mockReset();
  mocks.writeRangesFromSource.mockClear();
  mocks.emitSessionIndexUpdated.mockClear();
});

afterEach(() => {
  closeEasyDb();
  closeDb();
  setEasyDbPathForTests(null);
  setDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function forkHandler(): (request: any) => Promise<void> {
  const methods = new Map<string, (request: any) => Promise<void>>();
  registerChatRpcs({
    registerGatewayMethod(name: string, handler: (request: any) => Promise<void>) {
      methods.set(name, handler);
    },
    config: {},
    logger: { warn: vi.fn() },
  } as any);
  return methods.get("chat.fork")!;
}

function appendHandler(): (request: any) => Promise<void> {
  const methods = new Map<string, (request: any) => Promise<void>>();
  registerChatRpcs({
    registerGatewayMethod(name: string, handler: (request: any) => Promise<void>) {
      methods.set(name, handler);
    },
    config: {},
    logger: { warn: vi.fn() },
    runtime: { sessionInput: { deliver: mocks.deliverSessionInput } },
  } as any);
  return methods.get("chat.appendMessage")!;
}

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
      },
      respond: (ok: boolean, payload: any) => {
        response = { ok, payload };
      },
    });

    expect(mocks.deliverSessionInput).toHaveBeenCalledWith({
      sessionKey: "agent:main:aa:voice-chat",
      idempotencyKey: "audio-chunk:final",
      input: { kind: "user", text: "Final voice transcript" },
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
});

describe("chat.fork project inheritance", () => {
  it("copies the source project's authoritative assignment to the fork", async () => {
    const project = createProject({ name: "Fork destination" });
    const sourceSessionKey = "agent:main:aa:source-project-chat";
    sessionIndexOnStart({
      sessionKey: sourceSessionKey,
      sessionId: "source-session-id",
      agentId: "main",
    });
    sessionIndexSetProjectId(sourceSessionKey, project.id);
    sessionIndexSetTitle(sourceSessionKey, "Original chat");
    // The orchestration index is only a cache. Fork inheritance must read the
    // authoritative easy.db assignment even if this mirror is temporarily stale.
    getDb().prepare("UPDATE session_index SET projectId = ? WHERE sessionKey = ?")
      .run(DEFAULT_PROJECT_ID, sourceSessionKey);

    let response: { ok: boolean; payload: any } | undefined;
    await forkHandler()({
      params: { sourceSessionKey },
      respond: (ok: boolean, payload: any) => {
        response = { ok, payload };
      },
    });

    expect(response).toMatchObject({
      ok: true,
      payload: {
        projectId: project.id,
        title: "Fork of Original chat",
        messagesCopied: 2,
      },
    });
    const forkSessionKey = response!.payload.sessionKey as string;
    expect(getSessionProjectId(forkSessionKey)).toBe(project.id);
    expect(sessionIndexGet(forkSessionKey)).toMatchObject({
      projectId: project.id,
      messageCount: 2,
    });
    expect(sessionIndexGet(forkSessionKey)?.lastTextAt).not.toBeNull();
    expect(
      sessionIndexList({
        projectId: project.id,
        minMessages: 1,
        orderBy: "lastTextAt",
        order: "desc",
      }).map((row) => row.sessionKey),
    ).toContain(forkSessionKey);
    expect(
      sessionIndexList({ projectId: DEFAULT_PROJECT_ID }).map((row) => row.sessionKey),
    ).not.toContain(forkSessionKey);
    expect(mocks.emitSessionIndexUpdated).toHaveBeenCalledWith(forkSessionKey, {
      action: "fork",
      projectId: project.id,
    });
  });
});
