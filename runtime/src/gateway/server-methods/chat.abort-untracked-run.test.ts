import { afterEach, describe, expect, it, vi } from "vitest";
import { persistPendingChatAbortToSessionManager } from "../../agents/pi-embedded-runner/chat-abort-persistence.js";
import { __testing as runsTesting, setActiveEmbeddedRun } from "../../agents/pi-embedded-runner/runs.js";
import { createActiveRun, createChatAbortContext, invokeChatAbortHandler } from "./chat.abort.test-helpers.js";
import { chatHandlers } from "./chat.js";

/**
 * T-c205449d02e8: on mai at 00:27:30 on 27 Nov 2026, a scheduled task's run in a chat (cron job d3555d2b, `sleep 40`)
 * could not be stopped. `chat.abort {sessionKey}` answered `{ ok: true, aborted: false, cancelled: false,
 * pausedRunIds: [], runIds: [] }` and the run went on to its end: Stop reached only runs a client had started
 * (`chatAbortControllers`). The chat's Stop now stops the chat's run whoever started it, for the operator, ending it
 * as Stop ends any run (#446: the reason the runner reads, and the interrupted line queued first).
 */
describe("chat.abort and a run no client started", () => {
  const sessionKey = "main";
  const sessionId = "session-scheduled";
  const runId = "run-scheduled";
  const operator = { connId: "conn-op", connect: { device: { id: "dev-op" }, scopes: ["operator.admin"] } };
  const writer = { connId: "conn-w", connect: { device: { id: "dev-w" }, scopes: ["operator.write"] } };

  function startScheduledRun(key = sessionKey) {
    const abort = vi.fn();
    setActiveEmbeddedRun(
      sessionId,
      {
        queueMessage: async () => {},
        steerCustom: () => ({}),
        isStreaming: () => true,
        isCompacting: () => false,
        abort,
        runId,
        closedToSteering: "scheduled-task",
      },
      key,
    );
    return abort;
  }

  afterEach(() => {
    runsTesting.resetActiveEmbeddedRuns();
  });

  it("stops it for the operator, as Stop stops any run, with its interrupted line", async () => {
    const abort = startScheduledRun();
    const context = createChatAbortContext();

    const respond = await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context,
      request: { sessionKey },
      client: operator,
    });

    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true, aborted: true, runIds: [runId] }));
    expect(abort).toHaveBeenCalledTimes(1);
    expect(abort.mock.calls[0]?.[0]).toMatchObject({ abortReason: "user_stop", name: "AbortError" });
    // The page tears down as it does after any Stop.
    expect(context.broadcast).toHaveBeenCalledWith(
      "chat",
      expect.objectContaining({ runId, sessionKey, state: "aborted", abortReason: "user_stop" }),
    );
    // The run's unwinding writes "Response interrupted: you stopped it".
    const appendMessage = vi.fn(() => "notice-1");
    expect(
      persistPendingChatAbortToSessionManager({
        runId,
        sessionId,
        sessionKey,
        sessionFile: "/tmp/session.jsonl",
        sessionManager: { appendMessage } as never,
      }),
    ).toBe(true);
    expect(JSON.stringify(appendMessage.mock.calls)).toContain("user_stop");
  });

  it("stops it when the page names the run, as the Stop button does", async () => {
    const abort = startScheduledRun();
    const respond = await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context: createChatAbortContext(),
      request: { sessionKey, runId },
      client: operator,
    });

    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true, aborted: true, runIds: [runId] }));
    expect(abort).toHaveBeenCalledTimes(1);
  });

  it("never lets a connection that is not the operator's stop it", async () => {
    const abort = startScheduledRun();
    const respond = await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context: createChatAbortContext(),
      request: { sessionKey },
      client: writer,
    });

    expect(abort).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ aborted: false, runIds: [] }));
  });

  it("never stops another chat's run", async () => {
    const abort = startScheduledRun("agent:main:other");
    const respond = await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context: createChatAbortContext(),
      request: { sessionKey },
      client: operator,
    });

    expect(abort).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ aborted: false, runIds: [] }));
  });

  it("leaves a run a client started to the existing rule, stopped once", async () => {
    const abort = startScheduledRun();
    const context = createChatAbortContext({
      chatAbortControllers: new Map([[runId, createActiveRun(sessionKey, { sessionId })]]),
    });
    const respond = await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context,
      request: { sessionKey },
      client: operator,
    });

    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ aborted: true, runIds: [runId] }));
    // The client's controller carries the stop; the handle is not aborted a second time.
    expect(abort).not.toHaveBeenCalled();
  });
});
