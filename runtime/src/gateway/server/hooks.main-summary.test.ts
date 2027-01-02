import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliDeps } from "../../cli/deps.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resetOutsideWakeLimitForTests } from "../../infra/outside-wake-limit.js";
import { peekSystemEventEntries, resetSystemEventsForTest } from "../../infra/system-events.js";
import type { createSubsystemLogger } from "../../logging/subsystem.js";
import { setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { createHooksConfig } from "../hooks-test-helpers.js";
import { createResponse } from "../server-http.test-harness.js";

const MAIN_SESSION_KEY = "agent:main:main";
const HOOK_TOKEN = "hook-secret";

const { runCronIsolatedAgentTurnMock, requestSentryNowMock } = vi.hoisted(() => ({
  runCronIsolatedAgentTurnMock: vi.fn(),
  requestSentryNowMock: vi.fn(),
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({}) as PlayerOneConfig,
}));

vi.mock("../../config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions.js")>()),
  resolveMainSessionKeyFromConfig: () => MAIN_SESSION_KEY,
}));

vi.mock("../../cron/isolated-agent.js", () => ({
  runCronIsolatedAgentTurn: runCronIsolatedAgentTurnMock,
}));

vi.mock("../../infra/sentry-wake.js", () => ({
  requestSentryNow: requestSentryNowMock,
}));

const { createGatewayHooksRequestHandler } = await import("./hooks.js");

function makeAgentHookRequest(body: Record<string, unknown>): IncomingMessage {
  const payload = JSON.stringify(body);
  const req = Readable.from([payload]) as unknown as IncomingMessage;
  req.method = "POST";
  req.url = "/hooks/agent";
  req.headers = {
    host: "127.0.0.1:18789",
    authorization: `Bearer ${HOOK_TOKEN}`,
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(payload)),
  };
  req.socket = { remoteAddress: "127.0.0.1" } as IncomingMessage["socket"];
  return req;
}

function createHandler() {
  const hooksConfig = createHooksConfig();
  const logHooks = {
    warn: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
  } as unknown as ReturnType<typeof createSubsystemLogger>;

  return createGatewayHooksRequestHandler({
    deps: {} as CliDeps,
    getHooksConfig: () => hooksConfig,
    getClientIpConfig: () => ({}),
    bindHost: "127.0.0.1",
    port: 18789,
    logHooks,
  });
}

async function flushAsyncDispatch() {
  await vi.waitFor(() => {
    expect(runCronIsolatedAgentTurnMock).toHaveBeenCalled();
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("gateway agent hooks main-session summary policy", () => {
  beforeEach(() => {
    setOrchestrationDbPathForTests(":memory:");
    resetSystemEventsForTest();
    resetOutsideWakeLimitForTests();
    runCronIsolatedAgentTurnMock.mockReset();
    requestSentryNowMock.mockReset();
  });

  afterEach(() => {
    resetSystemEventsForTest();
    resetOutsideWakeLimitForTests();
    setOrchestrationDbPathForTests(null);
  });

  it("does not notify or wake the main session when deliver=false and the run succeeds", async () => {
    runCronIsolatedAgentTurnMock.mockResolvedValueOnce({
      status: "ok",
      summary: "Alert relayed inside its own turn",
      delivered: undefined,
      deliveryAttempted: false,
      deliveryOutcome: "not-requested",
    });
    const handler = createHandler();
    const req = makeAgentHookRequest({
      name: "QuietRelay",
      message: "Incoming event",
      deliver: false,
      wakeMode: "now",
    });
    const { res } = createResponse();

    expect(await handler(req, res)).toBe(true);
    expect(res.statusCode).toBe(200);
    await flushAsyncDispatch();

    expect(peekSystemEventEntries(MAIN_SESSION_KEY)).toHaveLength(0);
    expect(requestSentryNowMock).not.toHaveBeenCalled();

    // Explicit delivered=false on a quiet run also stays silent when status is ok.
    runCronIsolatedAgentTurnMock.mockReset();
    runCronIsolatedAgentTurnMock.mockResolvedValueOnce({
      status: "ok",
      summary: "Still quiet",
      delivered: false,
      deliveryAttempted: false,
    });
    const secondReq = makeAgentHookRequest({
      name: "QuietRelaySecond",
      message: "Second incoming event",
      deliver: false,
      wakeMode: "now",
    });
    const secondRes = createResponse();

    expect(await handler(secondReq, secondRes.res)).toBe(true);
    expect(secondRes.res.statusCode).toBe(200);
    await flushAsyncDispatch();

    expect(peekSystemEventEntries(MAIN_SESSION_KEY)).toHaveLength(0);
    expect(requestSentryNowMock).not.toHaveBeenCalled();
  });

  it("notifies and wakes the main session when deliver=true and delivery could not complete", async () => {
    runCronIsolatedAgentTurnMock.mockResolvedValueOnce({
      status: "ok",
      summary: "Service check summary",
      delivered: false,
      deliveryAttempted: false,
    });
    const handler = createHandler();
    const req = makeAgentHookRequest({
      name: "AlertChannel",
      message: "Incoming alert",
      deliver: true,
      wakeMode: "now",
    });
    const { res } = createResponse();

    expect(await handler(req, res)).toBe(true);
    expect(res.statusCode).toBe(200);

    await vi.waitFor(() => {
      expect(peekSystemEventEntries(MAIN_SESSION_KEY)).toHaveLength(1);
    });
    const pending = peekSystemEventEntries(MAIN_SESSION_KEY);
    expect(pending[0]?.origin).toBe("hook");
    expect(pending[0]?.text).toBe("Hook AlertChannel: Service check summary");
    expect(requestSentryNowMock).toHaveBeenCalledTimes(1);
  });

  it("notifies the main session when deliver=true and deliveryOutcome is missed even if deliveryAttempted=true", async () => {
    runCronIsolatedAgentTurnMock.mockResolvedValueOnce({
      status: "ok",
      summary: "Alert ready",
      delivered: false,
      deliveryAttempted: true,
      deliveryOutcome: "missed",
      deliveryError: "telegram is not set up on this instance",
    });
    const handler = createHandler();
    const req = makeAgentHookRequest({
      name: "MissingChannelHook",
      message: "Incoming alert",
      deliver: true,
      wakeMode: "now",
    });
    const { res } = createResponse();

    expect(await handler(req, res)).toBe(true);
    expect(res.statusCode).toBe(200);

    await vi.waitFor(() => {
      expect(peekSystemEventEntries(MAIN_SESSION_KEY)).toHaveLength(1);
    });
    const pending = peekSystemEventEntries(MAIN_SESSION_KEY);
    expect(pending[0]?.origin).toBe("hook");
    expect(pending[0]?.text).toBe("Hook MissingChannelHook: Alert ready");
    expect(requestSentryNowMock).toHaveBeenCalledTimes(1);
  });

  it("does not notify the main session when deliver=true already delivered or suppressed interim output", async () => {
    runCronIsolatedAgentTurnMock.mockResolvedValueOnce({
      status: "ok",
      summary: "Delivered directly",
      delivered: true,
      deliveryAttempted: true,
      deliveryOutcome: "delivered",
    });
    const handler = createHandler();
    const deliveredReq = makeAgentHookRequest({
      name: "DeliveredHook",
      message: "Incoming alert",
      deliver: true,
      wakeMode: "now",
    });
    const deliveredRes = createResponse();

    expect(await handler(deliveredReq, deliveredRes.res)).toBe(true);
    expect(deliveredRes.res.statusCode).toBe(200);
    await flushAsyncDispatch();

    expect(peekSystemEventEntries(MAIN_SESSION_KEY)).toHaveLength(0);
    expect(requestSentryNowMock).not.toHaveBeenCalled();

    runCronIsolatedAgentTurnMock.mockReset();
    runCronIsolatedAgentTurnMock.mockResolvedValueOnce({
      status: "ok",
      summary: "on it",
      delivered: undefined,
      deliveryAttempted: true,
      deliveryOutcome: "suppressed-other",
    });
    const suppressedReq = makeAgentHookRequest({
      name: "SuppressedInterimHook",
      message: "Incoming alert",
      deliver: true,
      wakeMode: "now",
    });
    const suppressedRes = createResponse();

    expect(await handler(suppressedReq, suppressedRes.res)).toBe(true);
    expect(suppressedRes.res.statusCode).toBe(200);
    await flushAsyncDispatch();

    expect(peekSystemEventEntries(MAIN_SESSION_KEY)).toHaveLength(0);
    expect(requestSentryNowMock).not.toHaveBeenCalled();
  });

  it("notifies and wakes the main session when the run fails, even with deliver=false", async () => {
    runCronIsolatedAgentTurnMock.mockResolvedValueOnce({
      status: "error",
      error: "model provider unavailable",
      delivered: undefined,
      deliveryAttempted: false,
      deliveryOutcome: "not-requested",
    });
    const handler = createHandler();
    const quietErrorReq = makeAgentHookRequest({
      name: "QuietFailure",
      message: "Incoming event",
      deliver: false,
      wakeMode: "now",
    });
    const quietErrorRes = createResponse();

    expect(await handler(quietErrorReq, quietErrorRes.res)).toBe(true);
    expect(quietErrorRes.res.statusCode).toBe(200);

    await vi.waitFor(() => {
      expect(peekSystemEventEntries(MAIN_SESSION_KEY)).toHaveLength(1);
    });
    let pending = peekSystemEventEntries(MAIN_SESSION_KEY);
    expect(pending[0]?.origin).toBe("hook");
    expect(pending[0]?.text).toBe("Hook QuietFailure (error): model provider unavailable");
    expect(requestSentryNowMock).toHaveBeenCalledTimes(1);

    // Thrown rejections on deliver=false also notify the main session.
    resetSystemEventsForTest();
    resetOutsideWakeLimitForTests();
    runCronIsolatedAgentTurnMock.mockReset();
    requestSentryNowMock.mockReset();
    runCronIsolatedAgentTurnMock.mockRejectedValueOnce(new Error("runner crashed"));
    const thrownHandler = createHandler();
    const thrownReq = makeAgentHookRequest({
      name: "QuietCrash",
      message: "Incoming event",
      deliver: false,
      wakeMode: "now",
    });
    const thrownRes = createResponse();

    expect(await thrownHandler(thrownReq, thrownRes.res)).toBe(true);
    expect(thrownRes.res.statusCode).toBe(200);

    await vi.waitFor(() => {
      expect(peekSystemEventEntries(MAIN_SESSION_KEY)).toHaveLength(1);
    });
    pending = peekSystemEventEntries(MAIN_SESSION_KEY);
    expect(pending[0]?.origin).toBe("hook");
    expect(pending[0]?.text).toBe("Hook QuietCrash (error): Error: runner crashed");
    expect(requestSentryNowMock).toHaveBeenCalledTimes(1);

    // Failures with deliver=true continue to notify the main session as well.
    resetSystemEventsForTest();
    resetOutsideWakeLimitForTests();
    runCronIsolatedAgentTurnMock.mockReset();
    requestSentryNowMock.mockReset();
    runCronIsolatedAgentTurnMock.mockResolvedValueOnce({
      status: "error",
      error: "could not resolve delivery target",
      delivered: undefined,
      deliveryAttempted: false,
      deliveryOutcome: "missed",
    });
    const deliveringHandler = createHandler();
    const deliveringErrorReq = makeAgentHookRequest({
      name: "DeliveringFailure",
      message: "Incoming event",
      deliver: true,
      wakeMode: "now",
    });
    const deliveringErrorRes = createResponse();

    expect(await deliveringHandler(deliveringErrorReq, deliveringErrorRes.res)).toBe(true);
    expect(deliveringErrorRes.res.statusCode).toBe(200);

    await vi.waitFor(() => {
      expect(peekSystemEventEntries(MAIN_SESSION_KEY)).toHaveLength(1);
    });
    pending = peekSystemEventEntries(MAIN_SESSION_KEY);
    expect(pending[0]?.origin).toBe("hook");
    expect(pending[0]?.text).toBe("Hook DeliveringFailure (error): could not resolve delivery target");
    expect(requestSentryNowMock).toHaveBeenCalledTimes(1);
  });
});
