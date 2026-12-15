import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { CommandLaneWithdrawnError } from "../../process/command-queue.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../protocol/client-info.js";
import { ErrorCodes } from "../protocol/index.js";
import type { DedupeEntry } from "../server-shared.js";
import type { GatewayRequestContext, GatewayRequestHandler } from "./types.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t1214-repeat-id-"));
process.env.PLAYER_ONE_STATE_DIR = tempDir;
const dbPath = path.join(tempDir, "1p.db");
const sessionsDir = path.join(tempDir, "sessions");
fs.mkdirSync(sessionsDir, { recursive: true });

const state = vi.hoisted(() => ({
  dispatchInboundMessage: vi.fn(),
  agentCommand: vi.fn(),
  transcribeAudioAttachments: vi.fn(),
  resolveA2aExecution: vi.fn(
    ():
      | { kind: "local" }
      | { kind: "remote"; target: { localAgentId: string; peerId: string; remoteAgentId: string } } => ({
      kind: "local",
    }),
  ),
  sendA2aConversationMessage: vi.fn(),
  sessionInputDeliver: vi.fn(),
  sessionsByKey: new Map<string, { sessionId: string; sessionFile: string }>(),
}));

vi.mock("../../auto-reply/dispatch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../auto-reply/dispatch.js")>()),
  dispatchInboundMessage: state.dispatchInboundMessage,
}));

vi.mock("../../commands/agent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../commands/agent.js")>()),
  agentCommand: state.agentCommand,
  agentCommandFromIngress: state.agentCommand,
}));

vi.mock("./agent-audio-transcription.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-audio-transcription.js")>()),
  transcribeAudioAttachments: state.transcribeAudioAttachments,
}));

vi.mock("../../a2a/dispatch/remote-execution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../a2a/dispatch/remote-execution.js")>()),
  resolveA2aExecution: state.resolveA2aExecution,
}));

vi.mock("../../a2a/conversation/outbound.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../a2a/conversation/outbound.js")>()),
  sendA2aConversationMessage: state.sendA2aConversationMessage,
}));

vi.mock("../../plugins/runtime/index.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../plugins/runtime/index.js")>();
  return {
    ...original,
    createPluginRuntime: (...args: Parameters<typeof original.createPluginRuntime>) => {
      const created = original.createPluginRuntime(...args);
      return {
        ...created,
        sessionInput: {
          ...created.sessionInput,
          deliver: state.sessionInputDeliver,
        },
      };
    },
  };
});

vi.mock("../../sessions/chat-attachment-manifest.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../sessions/chat-attachment-manifest.js")>();
  return {
    ...original,
    ensureAppendableSession: async (sessionKey: string) => {
      const canonical = sessionKey.startsWith("agent:") ? sessionKey : `agent:main:${sessionKey}`;
      let rec = state.sessionsByKey.get(canonical);
      if (!rec) {
        const sessionId = randomUUID();
        const filePath = path.join(sessionsDir, `${sessionId}.jsonl`);
        rec = { sessionId, sessionFile: filePath };
        state.sessionsByKey.set(canonical, rec);
      }
      if (!fs.existsSync(rec.sessionFile)) {
        fs.writeFileSync(
          rec.sessionFile,
          `${JSON.stringify({ type: "session", id: rec.sessionId, version: 3 })}\n`,
          "utf-8",
        );
      }
      return {
        agentId: "main",
        sessionId: rec.sessionId,
        filePath: rec.sessionFile,
        created: false,
      };
    },
  };
});

vi.mock("../../config/sessions.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../config/sessions.js")>();
  return {
    ...original,
    updateSessionStoreKeys: async ({
      mutate,
    }: {
      sessionKeys: string[];
      mutate: (store: Record<string, unknown>) => unknown;
    }) => {
      const store: Record<string, unknown> = {};
      return await mutate(store);
    },
  };
});

vi.mock("../session-utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../session-utils.js")>();
  return {
    ...original,
    loadSessionEntry: (rawKey: string) => {
      const canonical = rawKey.startsWith("agent:") ? rawKey : `agent:main:${rawKey}`;
      let rec = state.sessionsByKey.get(canonical);
      if (!rec) {
        const sessionId = randomUUID();
        rec = { sessionId, sessionFile: path.join(sessionsDir, `${sessionId}.jsonl`) };
        state.sessionsByKey.set(canonical, rec);
      }
      return {
        cfg: { session: { mainKey: "main" } },
        storePath: path.join(sessionsDir, "sessions.json"),
        entry: { sessionId: rec.sessionId, sessionFile: rec.sessionFile },
        canonicalKey: canonical,
      };
    },
    migrateAndPruneGatewaySessionStoreKey: ({ key }: { key: string }) => ({ primaryKey: key }),
  };
});

const { chatHandlers } = await import("./chat.js");
const { agentHandlers } = await import("./agent.js");
const { sessionsHandlers } = await import("./sessions.js");
const { chatAppendHandlers } = await import("./chat-append.js");

function createContext(): GatewayRequestContext {
  return {
    broadcast: vi.fn(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatAbortedRuns: new Map(),
    removeChatRun: vi.fn(),
    addChatRun: vi.fn(),
    dedupe: new Map<string, DedupeEntry>(),
    registerToolEventRecipient: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set<string>(),
    broadcastToConnIds: vi.fn(),
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
}

function createOperatorClient() {
  return {
    connId: "conn-1",
    connect: {
      client: {
        id: GATEWAY_CLIENT_NAMES.CONTROL_UI,
        mode: GATEWAY_CLIENT_MODES.WEBCHAT,
        version: "test",
        platform: "test",
      },
      role: "operator",
      scopes: ["operator.write", "operator.admin"],
    },
  } as never;
}

async function invoke(
  handler: GatewayRequestHandler,
  method: string,
  params: Record<string, unknown>,
  context = createContext(),
) {
  let result: { ok: boolean; payload?: unknown; error?: unknown } | undefined;
  await handler({
    params,
    req: { type: "req", id: randomUUID(), method },
    client: createOperatorClient(),
    isWebchatConnect: () => true,
    context,
    respond: (ok: boolean, payload?: unknown, error?: unknown) => {
      result ??= { ok, payload, error };
    },
  });
  return result!;
}

async function waitForCalls(spy: ReturnType<typeof vi.fn>, expected: number) {
  for (let i = 0; i < 40; i += 1) {
    if (spy.mock.calls.length >= expected) {
      return;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("durable repeat client message ID refusal across send paths (T-1214 Step 1)", () => {
  beforeEach(() => {
    closePlayerOneDb();
    setPlayerOneDbPathForTests(dbPath);
    getPlayerOneDb();
    state.dispatchInboundMessage
      .mockReset()
      .mockResolvedValue({ queuedFinal: false, counts: { tool: 0, block: 0, final: 1 } });
    state.agentCommand.mockReset().mockResolvedValue(undefined);
    state.transcribeAudioAttachments
      .mockReset()
      .mockResolvedValue({ message: "transcribed voice", voiceTranscriptionFailed: false });
    state.resolveA2aExecution.mockReset().mockReturnValue({ kind: "local" });
    state.sendA2aConversationMessage
      .mockReset()
      .mockResolvedValue({ status: "started", context: { contextKey: "ctx-1" } });
    state.sessionInputDeliver.mockReset().mockResolvedValue({ deliveryId: "deliv-1", status: "queued" });
    state.sessionsByKey.clear();
  });

  afterAll(() => {
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("refuses repeat chat.send past in-memory dedupe TTL and across DB reopen", async () => {
    const key = "agent:main:repeat-chat-local";
    const id = `idem-${randomUUID()}`;
    const ctx = createContext();

    const first = await invoke(
      chatHandlers["chat.send"],
      "chat.send",
      {
        sessionKey: key,
        message: "First send",
        idempotencyKey: id,
      },
      ctx,
    );
    expect(first.ok).toBe(true);
    await waitForCalls(state.dispatchInboundMessage, 1);
    // Allow .then() microtask settlement to record receipt.
    await new Promise((r) => setTimeout(r, 20));
    expect(state.dispatchInboundMessage).toHaveBeenCalledTimes(1);

    // Simulate >5m TTL eviction / gateway restart while DB file persists.
    ctx.dedupe.clear();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(dbPath);

    const repeat = await invoke(
      chatHandlers["chat.send"],
      "chat.send",
      {
        sessionKey: key,
        message: "First send",
        idempotencyKey: id,
      },
      createContext(),
    );
    expect(repeat.ok).toBe(false);
    expect(repeat.error).toMatchObject({
      code: ErrorCodes.INVALID_REQUEST,
      details: { reason: "duplicate_message_id" },
    });
    expect(state.dispatchInboundMessage).toHaveBeenCalledTimes(1);
  });

  it("refuses repeat chat.send on the remote A2A branch before outbound transport runs", async () => {
    state.resolveA2aExecution.mockReturnValue({
      kind: "remote",
      target: { localAgentId: "remote-agent", peerId: "peer-1", remoteAgentId: "remote-agent" },
    });
    const key = "agent:remote-agent:main";
    const id = `idem-${randomUUID()}`;

    const first = await invoke(chatHandlers["chat.send"], "chat.send", {
      sessionKey: key,
      message: "Hello remote",
      idempotencyKey: id,
    });
    expect(first.ok).toBe(true);
    expect(state.sendA2aConversationMessage).toHaveBeenCalledTimes(1);

    const repeat = await invoke(chatHandlers["chat.send"], "chat.send", {
      sessionKey: key,
      message: "Hello remote",
      idempotencyKey: id,
    });
    expect(repeat.ok).toBe(false);
    expect(repeat.error).toMatchObject({
      code: ErrorCodes.INVALID_REQUEST,
      details: { reason: "duplicate_message_id" },
    });
    expect(state.sendA2aConversationMessage).toHaveBeenCalledTimes(1);
  });

  it("refuses repeat agent (and voice attachment retries) past in-memory dedupe without re-transcribing", async () => {
    const key = "agent:main:repeat-agent";
    const id = `idem-${randomUUID()}`;

    const first = await invoke(agentHandlers.agent, "agent", {
      sessionKey: key,
      message: "Voice note",
      idempotencyKey: id,
      attachments: [{ type: "audio", mimeType: "audio/webm", fileName: "note.webm", content: "ZmFrZQ==" }],
    });
    expect(first.ok).toBe(true);
    expect(state.transcribeAudioAttachments).toHaveBeenCalledTimes(1);
    await waitForCalls(state.agentCommand, 1);

    const repeat = await invoke(
      agentHandlers.agent,
      "agent",
      {
        sessionKey: key,
        message: "Voice note",
        idempotencyKey: id,
        attachments: [{ type: "audio", mimeType: "audio/webm", fileName: "note.webm", content: "ZmFrZQ==" }],
      },
      createContext(),
    );
    expect(repeat.ok).toBe(false);
    expect(repeat.error).toMatchObject({
      code: ErrorCodes.INVALID_REQUEST,
      details: { reason: "duplicate_message_id" },
    });
    expect(state.transcribeAudioAttachments).toHaveBeenCalledTimes(1);
    expect(state.agentCommand).toHaveBeenCalledTimes(1);
  });

  it("refuses cross-door repeats between agent and chat.send", async () => {
    const key = "agent:main:cross-door";
    const ctx = createContext();
    const idFromAgent = `idem-${randomUUID()}`;

    const first = await invoke(
      agentHandlers.agent,
      "agent",
      {
        sessionKey: key,
        message: "Idle via agent",
        idempotencyKey: idFromAgent,
      },
      ctx,
    );
    expect(first.ok).toBe(true);

    const repeatViaChat = await invoke(
      chatHandlers["chat.send"],
      "chat.send",
      {
        sessionKey: key,
        message: "Idle via agent",
        idempotencyKey: idFromAgent,
      },
      ctx,
    );
    expect(repeatViaChat.ok).toBe(false);
    expect(repeatViaChat.error).toMatchObject({
      code: ErrorCodes.INVALID_REQUEST,
      details: { reason: "duplicate_message_id" },
    });

    const idFromChat = `idem-${randomUUID()}`;
    const chatFirst = await invoke(
      chatHandlers["chat.send"],
      "chat.send",
      {
        sessionKey: key,
        message: "Via chat",
        idempotencyKey: idFromChat,
      },
      ctx,
    );
    expect(chatFirst.ok).toBe(true);
    await waitForCalls(state.dispatchInboundMessage, 1);
    await new Promise((r) => setTimeout(r, 20));

    const repeatViaAgent = await invoke(
      agentHandlers.agent,
      "agent",
      {
        sessionKey: key,
        message: "Via chat",
        idempotencyKey: idFromChat,
      },
      ctx,
    );
    expect(repeatViaAgent.ok).toBe(false);
    expect(repeatViaAgent.error).toMatchObject({
      code: ErrorCodes.INVALID_REQUEST,
      details: { reason: "duplicate_message_id" },
    });
  });

  it("refuses repeat sessions.send and sessions.steer past dedupe cache", async () => {
    const key = "agent:main:sessions-repeat";
    const idSend = `idem-${randomUUID()}`;

    const firstSend = await invoke(sessionsHandlers["sessions.send"], "sessions.send", {
      key,
      message: "Via sessions.send",
      idempotencyKey: idSend,
    });
    expect(firstSend.ok).toBe(true);
    await waitForCalls(state.dispatchInboundMessage, 1);
    await new Promise((r) => setTimeout(r, 20));

    const repeatSend = await invoke(sessionsHandlers["sessions.send"], "sessions.send", {
      key,
      message: "Via sessions.send",
      idempotencyKey: idSend,
    });
    expect(repeatSend.ok).toBe(false);
    expect(repeatSend.error).toMatchObject({
      code: ErrorCodes.INVALID_REQUEST,
      details: { reason: "duplicate_message_id" },
    });

    const idSteer = `idem-${randomUUID()}`;
    const firstSteer = await invoke(sessionsHandlers["sessions.steer"], "sessions.steer", {
      key,
      message: "Via sessions.steer",
      idempotencyKey: idSteer,
    });
    expect(firstSteer.ok).toBe(true);
    await waitForCalls(state.dispatchInboundMessage, 2);
    await new Promise((r) => setTimeout(r, 20));

    const repeatSteer = await invoke(sessionsHandlers["sessions.steer"], "sessions.steer", {
      key,
      message: "Via sessions.steer",
      idempotencyKey: idSteer,
    });
    expect(repeatSteer.ok).toBe(false);
    expect(repeatSteer.error).toMatchObject({
      code: ErrorCodes.INVALID_REQUEST,
      details: { reason: "duplicate_message_id" },
    });
  });

  it("refuses repeat sessions.steer before interrupting an active run", async () => {
    const key = "agent:main:sessions-steer-active";
    const idSteer = `idem-${randomUUID()}`;

    const first = await invoke(sessionsHandlers["sessions.steer"], "sessions.steer", {
      key,
      message: "First steer",
      idempotencyKey: idSteer,
    });
    expect(first.ok).toBe(true);
    await waitForCalls(state.dispatchInboundMessage, 1);
    await new Promise((r) => setTimeout(r, 20));

    // Attach an active run to a fresh context (expired dedupe cache) and replay the same steer id.
    const ctxWithActiveRun = createContext();
    const activeAbortController = new AbortController();
    const rec = state.sessionsByKey.get(key)!;
    ctxWithActiveRun.chatAbortControllers.set("live-run-1", {
      controller: activeAbortController,
      sessionId: rec.sessionId,
      sessionKey: key,
      startedAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
    });

    const repeat = await invoke(
      sessionsHandlers["sessions.steer"],
      "sessions.steer",
      {
        key,
        message: "First steer",
        idempotencyKey: idSteer,
      },
      ctxWithActiveRun,
    );
    expect(repeat.ok).toBe(false);
    expect(repeat.error).toMatchObject({
      code: ErrorCodes.INVALID_REQUEST,
      details: { reason: "duplicate_message_id" },
    });
    expect(activeAbortController.signal.aborted).toBe(false);
    expect(ctxWithActiveRun.chatAbortControllers.has("live-run-1")).toBe(true);
  });

  it("refuses repeat chat.appendMessage (startTurn: true) and deduplicates startTurn: false against clientMessageId", async () => {
    const key = "agent:main:append-repeat";
    const deliveredId = `idem-${randomUUID()}`;

    const sendRes = await invoke(chatHandlers["chat.send"], "chat.send", {
      sessionKey: key,
      message: "Already reached chat",
      idempotencyKey: deliveredId,
    });
    expect(sendRes.ok).toBe(true);
    await waitForCalls(state.dispatchInboundMessage, 1);
    await new Promise((r) => setTimeout(r, 20));

    const retryTurn = await invoke(chatAppendHandlers["chat.appendMessage"], "chat.appendMessage", {
      sessionKey: key,
      role: "user",
      message: "Already reached chat",
      idempotencyKey: deliveredId,
      startTurn: true,
    });
    expect(retryTurn.ok).toBe(false);
    expect(retryTurn.error).toMatchObject({
      code: ErrorCodes.INVALID_REQUEST,
      details: { reason: "duplicate_message_id" },
    });
    expect(state.sessionInputDeliver).not.toHaveBeenCalled();

    // Pre-fix transcript entry carrying clientMessageId only:
    const transcriptClientId = `client-${randomUUID()}`;
    await chatAppendHandlers["chat.appendMessage"]({
      params: { sessionKey: key, role: "assistant", message: "warmup", startTurn: false },
      req: { type: "req", id: randomUUID(), method: "chat.appendMessage" },
      client: createOperatorClient(),
      isWebchatConnect: () => true,
      context: createContext(),
      respond: () => {},
    });
    const rec = state.sessionsByKey.get(key)!;
    fs.appendFileSync(
      rec.sessionFile,
      `${JSON.stringify({
        type: "message",
        id: "user-row-1",
        message: { role: "user", content: [{ type: "text", text: "Existing" }], clientMessageId: transcriptClientId },
      })}\n`,
      "utf-8",
    );
    const linesBefore = fs.readFileSync(rec.sessionFile, "utf-8").trim().split("\n").length;

    const appendDup = await invoke(chatAppendHandlers["chat.appendMessage"], "chat.appendMessage", {
      sessionKey: key,
      role: "user",
      message: "Existing",
      idempotencyKey: transcriptClientId,
      startTurn: false,
    });
    expect(appendDup.ok).toBe(true);
    expect(appendDup.payload).toMatchObject({ ok: true, messageId: "user-row-1" });
    const linesAfter = fs.readFileSync(rec.sessionFile, "utf-8").trim().split("\n").length;
    expect(linesAfter).toBe(linesBefore);
  });

  it("preserves dropped receipt reconciliation on chat.appendMessage while refusing processed receipts and other paths", async () => {
    const key = "agent:main:append-dropped-reconcile";
    const droppedId = `dropped-${randomUUID()}`;
    const db = getPlayerOneDb();
    db.prepare(
      `INSERT INTO session_input_receipts (
         session_key, idempotency_key, delivery_id, outcome, completed_at
       ) VALUES (?, ?, ?, 'dropped', ?)`,
    ).run(key, droppedId, "dropped-delivery-1", Date.now());

    state.sessionInputDeliver.mockResolvedValueOnce({
      deliveryId: "dropped-delivery-1",
      status: "dropped",
    });

    const appendDropped = await invoke(chatAppendHandlers["chat.appendMessage"], "chat.appendMessage", {
      sessionKey: key,
      role: "user",
      message: "Dropped voice note",
      idempotencyKey: droppedId,
      startTurn: true,
    });
    expect(appendDropped.ok).toBe(true);
    expect(appendDropped.payload).toMatchObject({
      ok: true,
      deliveryId: "dropped-delivery-1",
      deliveryStatus: "dropped",
    });
    expect(state.sessionInputDeliver).toHaveBeenCalledTimes(1);

    // Other send paths do not expose dropped-delivery reconciliation and still refuse repeat IDs.
    const sendDropped = await invoke(chatHandlers["chat.send"], "chat.send", {
      sessionKey: key,
      message: "Dropped voice note",
      idempotencyKey: droppedId,
    });
    expect(sendDropped.ok).toBe(false);
    expect(sendDropped.error).toMatchObject({
      code: ErrorCodes.INVALID_REQUEST,
      details: { reason: "duplicate_message_id" },
    });

    // A processed receipt from sessionInput.deliver is still refused on chat.appendMessage.
    const processedId = `processed-${randomUUID()}`;
    state.sessionInputDeliver.mockResolvedValueOnce({
      deliveryId: "processed-delivery-1",
      status: "processed",
    });
    const appendProcessed = await invoke(chatAppendHandlers["chat.appendMessage"], "chat.appendMessage", {
      sessionKey: key,
      role: "user",
      message: "Already processed",
      idempotencyKey: processedId,
      startTurn: true,
    });
    expect(appendProcessed.ok).toBe(false);
    expect(appendProcessed.error).toMatchObject({
      code: ErrorCodes.INVALID_REQUEST,
      details: { reason: "duplicate_message_id" },
    });
  });

  it("catches pre-fix transcript tail clientMessageId & midTurnClientMessageId and still permits paused retries", async () => {
    const key = "agent:main:transcript-tail-check";
    const sessionId = randomUUID();
    const sessionFile = path.join(sessionsDir, `${sessionId}.jsonl`);
    state.sessionsByKey.set(key, { sessionId, sessionFile });
    const preFixClientId = `prefix-user-${randomUUID()}`;
    const preFixMidTurnId = `prefix-mid-${randomUUID()}`;
    fs.writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: "session", id: sessionId, version: 3 }),
        JSON.stringify({
          type: "message",
          id: "u1",
          message: { role: "user", content: [{ type: "text", text: "Prior" }], clientMessageId: preFixClientId },
        }),
        JSON.stringify({
          type: "custom_message",
          customType: "player-one.mid_turn_message",
          id: "m1",
          details: { clientMessageId: preFixMidTurnId },
        }),
      ].join("\n") + "\n",
      "utf-8",
    );

    const dupUser = await invoke(chatHandlers["chat.send"], "chat.send", {
      sessionKey: key,
      message: "Prior",
      idempotencyKey: preFixClientId,
    });
    expect(dupUser.ok).toBe(false);
    expect(dupUser.error).toMatchObject({
      code: ErrorCodes.INVALID_REQUEST,
      details: { reason: "duplicate_message_id" },
    });

    const dupMid = await invoke(agentHandlers.agent, "agent", {
      sessionKey: key,
      message: "Steered prior",
      idempotencyKey: preFixMidTurnId,
    });
    expect(dupMid.ok).toBe(false);
    expect(dupMid.error).toMatchObject({
      code: ErrorCodes.INVALID_REQUEST,
      details: { reason: "duplicate_message_id" },
    });

    // Control: paused follow-up does NOT write a receipt and remains retryable with the same key.
    const pausedId = `paused-${randomUUID()}`;
    state.dispatchInboundMessage.mockRejectedValueOnce(new CommandLaneWithdrawnError("paused"));
    const pausedFirst = await invoke(chatHandlers["chat.send"], "chat.send", {
      sessionKey: key,
      message: "Paused then retried",
      idempotencyKey: pausedId,
    });
    expect(pausedFirst.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 20));

    const retried = await invoke(chatHandlers["chat.send"], "chat.send", {
      sessionKey: key,
      message: "Paused then retried",
      idempotencyKey: pausedId,
    });
    expect(retried.ok).toBe(true);
    await waitForCalls(state.dispatchInboundMessage, 2);
    expect(state.dispatchInboundMessage).toHaveBeenCalledTimes(2);
  });

  it("does not self-refuse session-input's own internal dispatch for a queued row", async () => {
    const key = "agent:main:session-input-internal";
    const queuedId = `queued-${randomUUID()}`;
    const db = getPlayerOneDb();
    db.prepare(
      `INSERT INTO session_input_queue (
         delivery_id, session_key, idempotency_key, input_kind, payload_json,
         attempts, available_at, created_at, updated_at
       ) VALUES (?, ?, ?, 'user', '{}', 0, ?, ?, ?)`,
    ).run(`deliv-${queuedId}`, key, queuedId, Date.now(), Date.now(), Date.now());

    let result: { ok: boolean; payload?: unknown; error?: unknown } | undefined;
    await agentHandlers.agent({
      params: {
        sessionKey: key,
        message: "Queued row dispatched by session-input",
        idempotencyKey: `dispatch-${randomUUID()}`,
        clientMessageId: queuedId,
      },
      req: { type: "req", id: randomUUID(), method: "agent" },
      client: {
        connId: "internal-session-input",
        connect: {
          client: {
            id: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
            mode: GATEWAY_CLIENT_MODES.BACKEND,
            version: "test",
            platform: "test",
          },
          role: "operator",
          scopes: ["operator.write"],
        },
        internal: { allowInternalSystemEntry: true, allowRemoteAuthorAttribution: true },
      } as never,
      isWebchatConnect: () => false,
      context: createContext(),
      respond: (ok: boolean, payload?: unknown, error?: unknown) => {
        result ??= { ok, payload, error };
      },
    });
    expect(result?.ok).toBe(true);
    await waitForCalls(state.agentCommand, 1);
    expect(state.agentCommand).toHaveBeenCalledTimes(1);
  });
});
