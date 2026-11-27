import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CURRENT_SESSION_VERSION, SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __testing as abortPersistenceTesting,
  persistPendingChatAbortToSessionManager,
} from "../../agents/pi-embedded-runner/chat-abort-persistence.js";
import { createActiveRun, createChatAbortContext, invokeChatAbortHandler } from "./chat.abort.test-helpers.js";

/** A row's key for one stop of a run: the run, the stop's time, and which row (`chat-abort-persistence.ts`). */
function isStopKey(key: unknown, runId: string, part: "assistant" | "abort-notice"): boolean {
  return typeof key === "string" && key.startsWith(`${runId}:`) && key.endsWith(`:${part}`);
}

type TranscriptLine = {
  message?: Record<string, unknown>;
};

const sessionEntryState = vi.hoisted(() => ({
  transcriptPath: "",
  sessionId: "",
}));

vi.mock("../session-utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../session-utils.js")>();
  return {
    ...original,
    loadSessionEntry: () => ({
      cfg: {},
      storePath: path.join(path.dirname(sessionEntryState.transcriptPath), "sessions.json"),
      entry: {
        sessionId: sessionEntryState.sessionId,
        sessionFile: sessionEntryState.transcriptPath,
      },
      canonicalKey: "main",
    }),
  };
});

const { chatHandlers } = await import("./chat.js");

async function writeTranscriptHeader(transcriptPath: string, sessionId: string) {
  const header = {
    type: "session",
    version: CURRENT_SESSION_VERSION,
    id: sessionId,
    timestamp: new Date(0).toISOString(),
    cwd: "/tmp",
  };
  await fs.writeFile(transcriptPath, `${JSON.stringify(header)}\n`, "utf-8");
}

async function readTranscriptLines(transcriptPath: string): Promise<TranscriptLine[]> {
  const raw = await fs.readFile(transcriptPath, "utf-8");
  return raw
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      try {
        return JSON.parse(line) as TranscriptLine;
      } catch {
        return {};
      }
    });
}

function setMockSessionEntry(transcriptPath: string, sessionId: string) {
  sessionEntryState.transcriptPath = transcriptPath;
  sessionEntryState.sessionId = sessionId;
}

function flushPendingAbortPersistence(params: { transcriptPath: string; sessionId: string; runIds: string[] }) {
  const sessionManager = SessionManager.open(params.transcriptPath);
  for (const runId of params.runIds) {
    persistPendingChatAbortToSessionManager({
      runId,
      sessionId: params.sessionId,
      sessionFile: params.transcriptPath,
      sessionManager,
    });
  }
}

async function createTranscriptFixture(prefix: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const sessionId = "sess-main";
  const transcriptPath = path.join(dir, `${sessionId}.jsonl`);
  await writeTranscriptHeader(transcriptPath, sessionId);
  setMockSessionEntry(transcriptPath, sessionId);
  return { transcriptPath, sessionId };
}

afterEach(() => {
  abortPersistenceTesting.reset();
  vi.restoreAllMocks();
});

describe("chat abort transcript persistence", () => {
  it("persists run-scoped abort partial with rpc metadata and idempotency", async () => {
    const { transcriptPath, sessionId } = await createTranscriptFixture("player-one-chat-abort-run-");
    const runId = "idem-abort-run-1";
    const respond = vi.fn();
    const context = createChatAbortContext({
      chatAbortControllers: new Map([[runId, createActiveRun("main", { sessionId })]]),
      chatRunBuffers: new Map([[runId, "Partial from run abort"]]),
      chatDeltaSentAt: new Map([[runId, Date.now()]]),
      removeChatRun: vi.fn().mockReturnValue({ sessionKey: "main", clientRunId: "client-idem-abort-run-1" }),
      agentRunSeq: new Map<string, number>([
        [runId, 2],
        ["client-idem-abort-run-1", 3],
      ]),
      broadcast: vi.fn(),
      nodeSendToSession: vi.fn(),
      logGateway: { info: vi.fn(), warn: vi.fn() },
    });
    const sessionOpenSpy = vi.spyOn(SessionManager, "open");

    await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context,
      request: { sessionKey: "main", runId },
      respond,
    });

    const [ok1, payload1] = respond.mock.calls.at(-1) ?? [];
    expect(ok1).toBe(true);
    expect(payload1).toMatchObject({ aborted: true, runIds: [runId] });
    expect(sessionOpenSpy).not.toHaveBeenCalled();
    sessionOpenSpy.mockRestore();
    expect(
      (await readTranscriptLines(transcriptPath)).some((line) => isStopKey(line.message?.idempotencyKey, runId, "assistant")),
    ).toBe(false);
    flushPendingAbortPersistence({ transcriptPath, sessionId, runIds: [runId] });

    context.chatAbortControllers.set(runId, createActiveRun("main", { sessionId }));
    context.chatRunBuffers.set(runId, "Partial from run abort");
    context.chatDeltaSentAt.set(runId, Date.now());

    await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context,
      request: { sessionKey: "main", runId },
      respond,
    });
    flushPendingAbortPersistence({ transcriptPath, sessionId, runIds: [runId] });

    const lines = await readTranscriptLines(transcriptPath);
    const persisted = lines
      .map((line) => line.message)
      .filter(
        (message): message is Record<string, unknown> =>
          Boolean(message) && isStopKey(message?.idempotencyKey, runId, "assistant"),
      );

    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      stopReason: "stop",
      idempotencyKey: expect.stringMatching(new RegExp(`^${runId}:\\d+:assistant$`)),
      playerOneAbort: {
        aborted: true,
        origin: "rpc",
        runId,
      },
    });
  });

  it("persists session-scoped abort partials with rpc metadata", async () => {
    const { transcriptPath, sessionId } = await createTranscriptFixture("player-one-chat-abort-session-");
    const respond = vi.fn();
    const context = createChatAbortContext({
      chatAbortControllers: new Map([
        ["run-a", createActiveRun("main", { sessionId })],
        ["run-b", createActiveRun("main", { sessionId })],
      ]),
      chatRunBuffers: new Map([
        ["run-a", "Session abort partial"],
        ["run-b", "   "],
      ]),
      chatDeltaSentAt: new Map([
        ["run-a", Date.now()],
        ["run-b", Date.now()],
      ]),
    });

    await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context,
      request: { sessionKey: "main" },
      respond,
    });

    const [ok, payload] = respond.mock.calls.at(-1) ?? [];
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ aborted: true });
    expect(payload.runIds).toEqual(expect.arrayContaining(["run-a", "run-b"]));
    flushPendingAbortPersistence({
      transcriptPath,
      sessionId,
      runIds: ["run-a", "run-b"],
    });

    const lines = await readTranscriptLines(transcriptPath);
    const runAPersisted = lines
      .map((line) => line.message)
      .find((message) => isStopKey(message?.idempotencyKey, "run-a", "assistant"));
    const runBPersisted = lines
      .map((line) => line.message)
      .find((message) => isStopKey(message?.idempotencyKey, "run-b", "assistant"));

    expect(runAPersisted).toMatchObject({
      idempotencyKey: expect.stringMatching(/^run-a:\d+:assistant$/u),
      playerOneAbort: {
        aborted: true,
        origin: "rpc",
        runId: "run-a",
      },
    });
    expect(runBPersisted).toBeUndefined();

    // The abort notice persists per aborted RUN, not per buffered partial:
    // run-b has a blank buffer but must still leave a durable record.
    for (const abortedRunId of ["run-a", "run-b"]) {
      const notice = lines
        .map((line) => line.message)
        .find((message) => isStopKey(message?.idempotencyKey, abortedRunId, "abort-notice"));
      expect(notice).toMatchObject({
        content: [{ type: "text", text: "[Response interrupted by user]" }],
        playerOneSystem: {
          type: "abort",
          data: { reason: "user_stop" },
        },
      });
    }
  });

  it("persists /stop partials with stop-command metadata", async () => {
    const { transcriptPath, sessionId } = await createTranscriptFixture("player-one-chat-stop-");
    const respond = vi.fn();
    const context = createChatAbortContext({
      chatAbortControllers: new Map([["run-stop-1", createActiveRun("main", { sessionId })]]),
      chatRunBuffers: new Map([["run-stop-1", "Partial from /stop"]]),
      chatDeltaSentAt: new Map([["run-stop-1", Date.now()]]),
      removeChatRun: vi.fn().mockReturnValue({ sessionKey: "main", clientRunId: "client-stop-1" }),
      agentRunSeq: new Map<string, number>([["run-stop-1", 1]]),
      dedupe: {
        get: vi.fn(),
      },
    });

    await chatHandlers["chat.send"]({
      params: {
        sessionKey: "main",
        message: "/stop",
        idempotencyKey: "idem-stop-req",
      },
      respond,
      context: context as never,
      req: {} as never,
      client: null,
      isWebchatConnect: () => false,
    });

    const [ok, payload] = respond.mock.calls.at(-1) ?? [];
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ aborted: true, runIds: ["run-stop-1"] });
    flushPendingAbortPersistence({
      transcriptPath,
      sessionId,
      runIds: ["run-stop-1"],
    });

    const lines = await readTranscriptLines(transcriptPath);
    const persisted = lines
      .map((line) => line.message)
      .find((message) => isStopKey(message?.idempotencyKey, "run-stop-1", "assistant"));

    expect(persisted).toMatchObject({
      idempotencyKey: expect.stringMatching(/^run-stop-1:\d+:assistant$/u),
      playerOneAbort: {
        aborted: true,
        origin: "stop-command",
        runId: "run-stop-1",
      },
    });
  });

  it("skips the partial but still persists the abort notice when partial text is blank", async () => {
    const { transcriptPath, sessionId } = await createTranscriptFixture("player-one-chat-abort-run-blank-");
    const runId = "idem-abort-run-blank";
    const respond = vi.fn();
    const context = createChatAbortContext({
      chatAbortControllers: new Map([[runId, createActiveRun("main", { sessionId })]]),
      chatRunBuffers: new Map([[runId, "  \n\t  "]]),
      chatDeltaSentAt: new Map([[runId, Date.now()]]),
    });

    await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context,
      request: { sessionKey: "main", runId },
      respond,
    });

    const [ok, payload] = respond.mock.calls.at(-1) ?? [];
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ aborted: true, runIds: [runId] });
    flushPendingAbortPersistence({ transcriptPath, sessionId, runIds: [runId] });

    const lines = await readTranscriptLines(transcriptPath);
    const persisted = lines
      .map((line) => line.message)
      .find((message) => isStopKey(message?.idempotencyKey, runId, "assistant"));
    expect(persisted).toBeUndefined();

    // A Stop landing during the tool phase has no buffered text, but the
    // durable notice must still be written -- without it the UI shows
    // nothing and the next-turn model never learns it was stopped.
    const notice = lines
      .map((line) => line.message)
      .find((message) => isStopKey(message?.idempotencyKey, runId, "abort-notice"));
    expect(notice).toMatchObject({
      content: [{ type: "text", text: "[Response interrupted by user]" }],
      playerOneSystem: {
        type: "abort",
        data: { reason: "user_stop" },
      },
    });
  });
});
