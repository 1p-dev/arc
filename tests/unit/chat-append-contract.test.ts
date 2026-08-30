import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * CHUNK 09 SERIES B PIN -- the `chat.appendMessage` wire contract.
 *
 * `chat-fork-project.test.ts` already drives the durable-delivery and attachment
 * paths. What it does not cover, and what this file pins before the three chat
 * methods become core gateway handlers, is the CONTRACT a client reads:
 *
 *  - the seven distinct `invalid_params` sentences, each of which the UI renders
 *    verbatim (`AgentRuntimeProvider` throws `payload.message`; `useChatSync`
 *    toasts it). None of the 5 call sites branches on the error CODE, so the
 *    sentences are the contract, exactly as chunk 08 found for `workspace.*`.
 *  - the whole `inline_user_turn_rejected` envelope, field by field, because
 *    `useChatSync:readInlineUserTurnRejection` reads five of its fields and
 *    accepts them from EITHER `error` or `payload`.
 *  - the plain (non-startTurn) append, whose ok payload nothing reads: it is
 *    pinned through the side effects the caller depends on instead -- the
 *    transcript write, `sessionIndexOnStart`/`OnMessage`, and the
 *    `session_index.updated` event that repaints the sidebar row.
 *
 * The boundary modules are doubled and everything between them is real. Doubles
 * are aimed at the module the code BINDS so they bite on both sides of the move;
 * `session-transcript` is the exception, because that subpath implements
 * `appendTranscriptMessage` itself rather than re-exporting a gateway module.
 */

const mocks = vi.hoisted(() => ({
  appendTranscriptMessage: vi.fn(() => "msg-1"),
  appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true }) as { ok: boolean; error?: string }),
  ensureAppendableSession: vi.fn(async () => ({
    agentId: "ada",
    sessionId: "sid-1",
    filePath: "/tmp/sid-1.jsonl",
    created: false,
    easySessionVersion: 4,
  })),
  deliver: vi.fn(async () => ({ deliveryId: "d-1", status: "queued" })),
  deliveryStatus: vi.fn(),
  cancel: vi.fn(),
  sessionIndexOnStart: vi.fn(),
  sessionIndexOnMessage: vi.fn(),
  emitSessionIndexUpdated: vi.fn(),
  hasDynamicSurface: vi.fn(() => false),
  transcribeAudioAttachmentRefs: vi.fn(async () => [] as string[]),
  requireChatAttachmentRefsAccess: vi.fn(async () => undefined),
}));

vi.mock("easy/plugin-sdk/session-transcript", () => ({
  appendTranscriptMessage: mocks.appendTranscriptMessage,
  // Named for the real `chat-attachments.ts` graph below, which imports both
  // from this subpath. `ensureAppendableSession` is the only caller and it is
  // replaced, so these two are never invoked -- but a mock that omits a name
  // its importer binds throws on access rather than reading as undefined.
  createEasySessionTranscriptHeader: vi.fn(() => ({ type: "easy-session-header" })),
  CURRENT_EASY_SESSION_VERSION: 4,
}));

vi.mock("easy/plugin-sdk/system-entry", () => ({
  appendSystemEntryInSessionLane: mocks.appendSystemEntryInSessionLane,
}));

vi.mock("../../plugin/src/chat-attachments.js", async (importOriginal) => ({
  // importOriginal: the manifest codec is REAL here, because the inline-limit
  // and transcription branches below are decided by what it extracts. Only the
  // three boundary calls are replaced.
  ...(await importOriginal<Record<string, unknown>>()),
  ensureAppendableSession: mocks.ensureAppendableSession,
  transcribeAudioAttachmentRefs: mocks.transcribeAudioAttachmentRefs,
  requireChatAttachmentRefsAccess: mocks.requireChatAttachmentRefsAccess,
}));

vi.mock("../../easyclaw/src/chat-catalog/session-index.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sessionIndexOnStart: mocks.sessionIndexOnStart,
  sessionIndexOnMessage: mocks.sessionIndexOnMessage,
}));

vi.mock("../../easyclaw/src/infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitSessionIndexUpdated: mocks.emitSessionIndexUpdated,
}));

vi.mock("../../easyclaw/src/sessions/surface-presence.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  hasDynamicSurface: mocks.hasDynamicSurface,
}));

import { registerChatRpcs } from "../../plugin/src/rpc/chat.js";

const SESSION = "agent:ada:main";
const LIMIT_BYTES = 30 * 1024;

type Response = { ok: boolean; payload?: any };

function handlers() {
  const methods = new Map<string, (request: any) => Promise<void>>();
  registerChatRpcs({
    registerGatewayMethod(name: string, handler: (request: any) => Promise<void>) {
      methods.set(name, handler);
    },
    config: {},
    logger: { info: vi.fn(), warn: vi.fn() },
    runtime: {
      sessionInput: {
        deliver: mocks.deliver,
        deliveryStatus: mocks.deliveryStatus,
        cancel: mocks.cancel,
      },
    },
  } as any);
  return methods;
}

async function call(method: string, params: Record<string, unknown>): Promise<Response> {
  const handler = handlers().get(method);
  if (!handler) throw new Error(`method not registered: ${method}`);
  let response: Response | undefined;
  await handler({
    params,
    respond: (ok: boolean, payload?: unknown) => {
      response = { ok, payload };
    },
  });
  if (!response) throw new Error(`${method} did not respond`);
  return response;
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockClear();
  mocks.appendTranscriptMessage.mockReturnValue("msg-1");
  mocks.ensureAppendableSession.mockResolvedValue({
    agentId: "ada",
    sessionId: "sid-1",
    filePath: "/tmp/sid-1.jsonl",
    created: false,
    easySessionVersion: 4,
  });
  mocks.deliver.mockResolvedValue({ deliveryId: "d-1", status: "queued" });
  mocks.appendSystemEntryInSessionLane.mockResolvedValue({ ok: true });
  mocks.transcribeAudioAttachmentRefs.mockResolvedValue([]);
  mocks.hasDynamicSurface.mockReturnValue(false);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("chat.appendMessage: the three methods are registered under these names", () => {
  it("registers exactly the three chat methods this module owns", () => {
    expect([...handlers().keys()]).toEqual([
      "chat.deliveryStatus",
      "chat.deliveryCancel",
      "chat.appendMessage",
    ]);
  });
});

describe("chat.appendMessage: the invalid_params sentences a client renders", () => {
  it.each([
    [
      "no session key",
      { message: "hi" },
      "sessionKey, message, and role ('user' or 'assistant') are required",
    ],
    [
      "empty message",
      { sessionKey: SESSION, message: "   " },
      "sessionKey, message, and role ('user' or 'assistant') are required",
    ],
    [
      "an unknown role",
      { sessionKey: SESSION, message: "hi", role: "system" },
      "sessionKey, message, and role ('user' or 'assistant') are required",
    ],
    [
      "startTurn without an idempotency key",
      { sessionKey: SESSION, message: "hi", startTurn: true },
      "startTurn requires a user message and a stable idempotencyKey",
    ],
    [
      "startTurn on an assistant message",
      { sessionKey: SESSION, message: "hi", role: "assistant", startTurn: true, idempotencyKey: "k" },
      "startTurn requires a user message and a stable idempotencyKey",
    ],
    [
      "sessionOverrides without startTurn",
      { sessionKey: SESSION, message: "hi", sessionOverrides: { model: "opus" } },
      "sessionOverrides can only be used when startTurn is true",
    ],
    [
      "a non-string extraSystemPrompt",
      { sessionKey: SESSION, message: "hi", extraSystemPrompt: 7 },
      "extraSystemPrompt must be a string",
    ],
    [
      "extraSystemPrompt without startTurn",
      { sessionKey: SESSION, message: "hi", extraSystemPrompt: "be brief" },
      "extraSystemPrompt can only be used when startTurn is true",
    ],
  ])("refuses %s before any session exists", async (_name, params, message) => {
    expect(await call("chat.appendMessage", params)).toEqual({
      ok: false,
      payload: { error: "invalid_params", message },
    });
    expect(mocks.ensureAppendableSession).not.toHaveBeenCalled();
    expect(mocks.deliver).not.toHaveBeenCalled();
  });

  it.each([
    ["a non-object", "nope", "sessionOverrides must be an object"],
    ["an array", [], "sessionOverrides must be an object"],
    [
      "an unknown field",
      { temperature: 0.5 },
      "sessionOverrides contains an unsupported field: temperature",
    ],
    ["a non-boolean fastMode", { fastMode: "yes" }, "sessionOverrides.fastMode must be a boolean or null"],
    [
      "an unknown responseUsage",
      { responseUsage: "loud" },
      "sessionOverrides.responseUsage must be off, tokens, full, on, or null",
    ],
    [
      "an empty model string",
      { model: "" },
      "sessionOverrides.model must be a non-empty string or null",
    ],
  ])("refuses sessionOverrides that are %s", async (_name, sessionOverrides, message) => {
    expect(
      await call("chat.appendMessage", {
        sessionKey: SESSION,
        message: "hi",
        startTurn: true,
        idempotencyKey: "k",
        sessionOverrides,
      }),
    ).toEqual({ ok: false, payload: { error: "invalid_params", message } });
  });

  it("accepts null for every nullable override, which is how the UI clears one", async () => {
    const response = await call("chat.appendMessage", {
      sessionKey: SESSION,
      message: "hi",
      startTurn: true,
      idempotencyKey: "k",
      sessionOverrides: {
        model: null,
        thinkingLevel: null,
        fastMode: null,
        verboseLevel: null,
        reasoningLevel: null,
        responseUsage: null,
        elevatedLevel: null,
      },
    });
    expect(response.ok).toBe(true);
    expect(mocks.deliver.mock.calls[0]?.[0].input.sessionOverrides).toEqual({
      model: null,
      thinkingLevel: null,
      fastMode: null,
      verboseLevel: null,
      reasoningLevel: null,
      responseUsage: null,
      elevatedLevel: null,
    });
  });
});

describe("chat.appendMessage: the plain append", () => {
  it("writes the transcript line, updates the index and repaints the sidebar", async () => {
    const response = await call("chat.appendMessage", {
      sessionKey: SESSION,
      message: "hello there",
      role: "user",
      idempotencyKey: "k-1",
    });
    expect(response).toEqual({
      ok: true,
      payload: { ok: true, messageId: "msg-1", sessionId: "sid-1", createdSession: false },
    });
    expect(mocks.appendTranscriptMessage).toHaveBeenCalledWith("/tmp/sid-1.jsonl", {
      role: "user",
      content: "hello there",
      timestamp: expect.any(Number),
      idempotencyKey: "k-1",
    });
    expect(mocks.sessionIndexOnStart).toHaveBeenCalledWith({
      sessionKey: SESSION,
      sessionId: "sid-1",
      agentId: "ada",
      easySessionVersion: 4,
    });
    expect(mocks.sessionIndexOnMessage).toHaveBeenCalledWith({
      sessionKey: SESSION,
      text: "hello there",
      role: "user",
      agentId: "ada",
      unread: undefined,
    });
    expect(mocks.emitSessionIndexUpdated).toHaveBeenCalledWith(SESSION, {
      action: "append_message",
      agentId: "ada",
      role: "user",
    });
    expect(mocks.deliver).not.toHaveBeenCalled();
  });

  it("reports a session it had to create", async () => {
    mocks.ensureAppendableSession.mockResolvedValue({
      agentId: "ada",
      sessionId: "sid-new",
      filePath: "/tmp/sid-new.jsonl",
      created: true,
      easySessionVersion: 4,
    });
    expect(
      (await call("chat.appendMessage", { sessionKey: SESSION, message: "hi", role: "user" }))
        .payload,
    ).toMatchObject({ createdSession: true, sessionId: "sid-new" });
  });

  it("marks an assistant append unread only when no webchat surface is attached", async () => {
    await call("chat.appendMessage", { sessionKey: SESSION, message: "hi", role: "assistant" });
    expect(mocks.sessionIndexOnMessage).toHaveBeenCalledWith(
      expect.objectContaining({ role: "assistant", unread: true }),
    );
    mocks.hasDynamicSurface.mockReturnValue(true);
    await call("chat.appendMessage", { sessionKey: SESSION, message: "hi", role: "assistant" });
    expect(mocks.sessionIndexOnMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ role: "assistant", unread: false }),
    );
  });

  it("indexes the displayText, not the manifest the transcript keeps", async () => {
    // The sidebar preview is the one place the manifest must never appear.
    await call("chat.appendMessage", {
      sessionKey: SESSION,
      message: "look at this",
      displayText: "Photo",
      role: "user",
    });
    expect(mocks.sessionIndexOnMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Photo" }),
    );
  });

  it("answers append_failed when the transcript write throws", async () => {
    mocks.appendTranscriptMessage.mockImplementation(() => {
      throw new Error("Transcript append was not persisted: msg-1");
    });
    expect(await call("chat.appendMessage", { sessionKey: SESSION, message: "hi", role: "user" }))
      .toEqual({
        ok: false,
        payload: {
          error: "append_failed",
          message: "Transcript append was not persisted: msg-1",
        },
      });
    expect(mocks.sessionIndexOnMessage).not.toHaveBeenCalled();
  });
});

describe("chat.appendMessage: the inline user-turn cap", () => {
  const oversize = "x".repeat(LIMIT_BYTES + 1);

  it("refuses with the whole envelope the composer reads", async () => {
    const response = await call("chat.appendMessage", {
      sessionKey: SESSION,
      message: oversize,
      role: "user",
      idempotencyKey: "k-1",
    });
    expect(response.ok).toBe(false);
    expect(response.payload).toEqual({
      error: "inline_user_turn_rejected",
      message:
        `Attempted inline text: ${LIMIT_BYTES + 1} UTF-8 bytes. Limit: ${LIMIT_BYTES} bytes. ` +
        "Cut the long text, then paste it into the composer again so Easy adds it as a pasted-text attachment.",
      details: {
        inlineUserTurnRejected: true,
        code: "inline_user_turn_rejected",
        attemptedBytes: LIMIT_BYTES + 1,
        limitBytes: LIMIT_BYTES,
      },
    });
    expect(mocks.appendTranscriptMessage).not.toHaveBeenCalled();
    expect(mocks.deliver).not.toHaveBeenCalled();
  });

  it("persists a warning on the transcript, keyed off the caller's idempotency key", async () => {
    await call("chat.appendMessage", {
      sessionKey: SESSION,
      message: oversize,
      role: "user",
      idempotencyKey: "k-1",
    });
    expect(mocks.appendSystemEntryInSessionLane).toHaveBeenCalledWith({
      sessionKey: SESSION,
      type: "inline-user-turn-rejected",
      severity: "warn",
      text: expect.stringContaining("Attempted inline text:"),
      data: { attemptedBytes: LIMIT_BYTES + 1, limitBytes: LIMIT_BYTES },
      idempotencyKey: "k-1:inline-user-turn-rejected",
    });
  });

  it("still refuses when the warning could not be persisted", async () => {
    mocks.appendSystemEntryInSessionLane.mockResolvedValue({ ok: false, error: "no session id" });
    const response = await call("chat.appendMessage", {
      sessionKey: SESSION,
      message: oversize,
      role: "user",
    });
    expect(response.payload).toMatchObject({ error: "inline_user_turn_rejected" });
  });

  it("does NOT count a valid attachment manifest against the cap", async () => {
    const refs = [
      {
        workspaceId: "ws-1",
        path: "media/uploads/big.bin",
        fileName: "big.bin",
        mimeType: "application/octet-stream",
        size: 1,
      },
    ];
    const padded = `${"x".repeat(1_000)}\n\n<chat-attachments>${JSON.stringify(
      refs,
    )}${"".padEnd(0)}</chat-attachments>`;
    const response = await call("chat.appendMessage", {
      sessionKey: SESSION,
      message: padded,
      role: "user",
    });
    expect(response.ok).toBe(true);
  });

  it("counts an assistant append too -- the cap is on the text, not the role", async () => {
    // The rejection is computed only for user messages; an assistant append of
    // the same size goes through. This is the branch, pinned so a move cannot
    // quietly widen or narrow it.
    expect(
      (await call("chat.appendMessage", { sessionKey: SESSION, message: oversize, role: "assistant" }))
        .ok,
    ).toBe(true);
  });

  it("surfaces the same envelope when the DELIVER path raises it", async () => {
    // A second, distinct code path: the durable queue re-checks the limit with
    // the session's own context and throws `InlineUserTurnRejectedError`.
    mocks.deliver.mockRejectedValue(
      Object.assign(new Error("too big"), {
        code: "inline_user_turn_rejected",
        details: {
          inlineUserTurnRejected: true,
          code: "inline_user_turn_rejected",
          attemptedBytes: 40_000,
          limitBytes: LIMIT_BYTES,
        },
      }),
    );
    expect(
      await call("chat.appendMessage", {
        sessionKey: SESSION,
        message: "hi",
        role: "user",
        startTurn: true,
        idempotencyKey: "k-1",
      }),
    ).toEqual({
      ok: false,
      payload: {
        error: "inline_user_turn_rejected",
        message: "too big",
        details: {
          inlineUserTurnRejected: true,
          code: "inline_user_turn_rejected",
          attemptedBytes: 40_000,
          limitBytes: LIMIT_BYTES,
        },
      },
    });
  });

  it("falls back to append_failed for a rejection whose byte counts are not sane", async () => {
    mocks.deliver.mockRejectedValue(
      Object.assign(new Error("bad shape"), {
        code: "inline_user_turn_rejected",
        details: { attemptedBytes: -1, limitBytes: LIMIT_BYTES },
      }),
    );
    expect(
      (
        await call("chat.appendMessage", {
          sessionKey: SESSION,
          message: "hi",
          role: "user",
          startTurn: true,
          idempotencyKey: "k-1",
        })
      ).payload,
    ).toEqual({ error: "append_failed", message: "bad shape" });
  });
});

describe("chat.appendMessage: the durable turn", () => {
  it("returns the receipt fields the composer stamps on its pending row", async () => {
    mocks.deliver.mockResolvedValue({ deliveryId: "d-9", status: "processing" });
    expect(
      await call("chat.appendMessage", {
        sessionKey: SESSION,
        message: "hi",
        role: "user",
        startTurn: true,
        idempotencyKey: "k-1",
      }),
    ).toEqual({
      ok: true,
      payload: {
        ok: true,
        deliveryId: "d-9",
        deliveryStatus: "processing",
        sessionId: "sid-1",
        createdSession: false,
      },
    });
    expect(mocks.appendTranscriptMessage).not.toHaveBeenCalled();
    expect(mocks.sessionIndexOnMessage).not.toHaveBeenCalled();
  });

  it("carries the extra system prompt through to the queued input", async () => {
    await call("chat.appendMessage", {
      sessionKey: SESSION,
      message: "hi",
      role: "user",
      startTurn: true,
      idempotencyKey: "k-1",
      extraSystemPrompt: "be brief",
    });
    expect(mocks.deliver).toHaveBeenCalledWith({
      sessionKey: SESSION,
      idempotencyKey: "k-1",
      input: {
        kind: "user",
        text: "hi",
        inlineTextBytes: 2,
        extraSystemPrompt: "be brief",
      },
      steerMode: "defer",
    });
  });

  it("counts inlineTextBytes with the valid manifest removed", async () => {
    const refs = [
      {
        workspaceId: "ws-1",
        path: "a.png",
        fileName: "a.png",
        mimeType: "image/png",
        size: 1,
      },
    ];
    await call("chat.appendMessage", {
      sessionKey: SESSION,
      message: `hi\n\n<chat-attachments>${JSON.stringify(refs)}</chat-attachments>`,
      role: "user",
      startTurn: true,
      idempotencyKey: "k-1",
    });
    expect(mocks.deliver.mock.calls[0]?.[0].input.inlineTextBytes).toBe(2);
  });

  it("answers transcription_failed when an audio attachment yields nothing", async () => {
    const refs = [
      {
        workspaceId: "ws-1",
        path: "media/note.webm",
        fileName: "note.webm",
        mimeType: "audio/webm",
        size: 10,
        origin: "voice-recorder",
      },
    ];
    mocks.transcribeAudioAttachmentRefs.mockResolvedValue([]);
    expect(
      await call("chat.appendMessage", {
        sessionKey: SESSION,
        message: `[Audio message]\n\n<chat-attachments>${JSON.stringify(refs)}</chat-attachments>`,
        role: "user",
      }),
    ).toEqual({
      ok: false,
      payload: {
        error: "transcription_failed",
        message:
          "Voice transcription failed. Record the message again, then check the Groq speech-to-text connection if it continues.",
      },
    });
  });

  it("replaces the placeholder text with the transcript and keeps the manifest", async () => {
    const refs = [
      {
        workspaceId: "ws-1",
        path: "media/note.webm",
        fileName: "note.webm",
        mimeType: "audio/webm",
        size: 10,
        origin: "voice-recorder",
      },
    ];
    mocks.transcribeAudioAttachmentRefs.mockResolvedValue(["book the flight"]);
    await call("chat.appendMessage", {
      sessionKey: SESSION,
      message: `[Audio message]\n\n<chat-attachments>${JSON.stringify(refs)}</chat-attachments>`,
      role: "user",
    });
    expect(mocks.appendTranscriptMessage.mock.calls[0]?.[1]).toMatchObject({
      content: `book the flight\n\n<chat-attachments>${JSON.stringify(refs)}</chat-attachments>`,
    });
    // The sidebar preview gets the words, never the manifest.
    expect(mocks.sessionIndexOnMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: "book the flight" }),
    );
  });
});

describe("chat.deliveryStatus and chat.deliveryCancel refusals", () => {
  it("reports a failing status lookup rather than throwing", async () => {
    mocks.deliveryStatus.mockRejectedValue(new Error("queue unavailable"));
    expect(
      await call("chat.deliveryStatus", { sessionKey: SESSION, idempotencyKey: "k" }),
    ).toEqual({
      ok: false,
      payload: { error: "delivery_status_failed", message: "queue unavailable" },
    });
  });

  it("falls back to a sentence when the status lookup throws a non-Error", async () => {
    mocks.deliveryStatus.mockRejectedValue("nope");
    expect(
      (await call("chat.deliveryStatus", { sessionKey: SESSION, idempotencyKey: "k" })).payload,
    ).toEqual({
      error: "delivery_status_failed",
      message: "Could not check message delivery",
    });
  });

  it("reports a failing cancellation rather than throwing", async () => {
    mocks.cancel.mockRejectedValue(new Error("already running"));
    expect(await call("chat.deliveryCancel", { sessionKey: SESSION, idempotencyKey: "k" })).toEqual({
      ok: false,
      payload: { error: "delivery_cancel_failed", message: "already running" },
    });
  });

  it("falls back to a sentence when the cancellation throws a non-Error", async () => {
    mocks.cancel.mockRejectedValue("nope");
    expect(
      (await call("chat.deliveryCancel", { sessionKey: SESSION, idempotencyKey: "k" })).payload,
    ).toEqual({ error: "delivery_cancel_failed", message: "Could not cancel message delivery" });
  });

  it("trims both identifiers before the runtime sees them", async () => {
    mocks.deliveryStatus.mockResolvedValue({ status: "queued", deliveryId: "d-1" });
    await call("chat.deliveryStatus", { sessionKey: `  ${SESSION}  `, idempotencyKey: " k " });
    expect(mocks.deliveryStatus).toHaveBeenCalledWith({ sessionKey: SESSION, idempotencyKey: "k" });
  });

  it("passes the runtime's status result through untouched", async () => {
    // The composer reads `status` and `deliveryId`; anything else the queue adds
    // reaches it unchanged, which is what makes this method a pass-through.
    const result = { status: "processed", deliveryId: "d-1", attempts: 2 };
    mocks.deliveryStatus.mockResolvedValue(result);
    expect(
      (await call("chat.deliveryStatus", { sessionKey: SESSION, idempotencyKey: "k" })).payload,
    ).toEqual(result);
  });
});
