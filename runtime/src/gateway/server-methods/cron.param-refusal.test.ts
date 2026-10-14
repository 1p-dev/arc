/**
 * Every cron refusal about the caller's own parameters answers the same way.
 *
 * The 0.3.206 integration-4 probe read the impossible-schedule refusal as
 * `errorCode=UNAVAILABLE errorMessage=Error: cron: schedule expression ...`
 * (abnormality 2), and the fix typed that one error and caught that one error.
 * Integration-5 then sent `cron.add` with `delivery: {mode:"webhook",
 * to:"not-a-url"}` and read the identical pair of faults back on the sibling
 * refusal (abnormality 1): `errorCode=UNAVAILABLE errorMessage=Error: cron
 * webhook delivery requires delivery.to to be a valid http(s) URL`, with
 * `ERROR ... request handler failed: Error: cron webhook delivery requires
 * delivery.to to be a valid http(s) URL` beside it in the log. "Service
 * unavailable" is the wrong class for a typo in a URL, and a typo in a URL is
 * not an incident for the operator's error log.
 *
 * These run the REAL `CronService` behind the real handler, so the refusal is
 * the sentence the service actually throws and the class is the one the wire
 * actually carries. Nothing reaching the generic request wrapper is the proof
 * about the log line: the wrapper is the only thing that writes
 * `request handler failed`, and it only sees what the handler rethrows.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CronService } from "../../cron/service.js";
import { createCronStoreHarness, createNoopLogger, installCronTestHooks } from "../../cron/service.test-harness.js";

vi.mock("../../cron/delivery-preflight.js", () => ({
  checkCronDeliveryResolvable: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: vi.fn(() => ({ channels: {} })),
}));

vi.mock("../../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-scope.js")>()),
  resolveDefaultAgentId: vi.fn(() => "main"),
}));

const { cronHandlers } = await import("./cron.js");

const noopLogger = createNoopLogger();
const { makeStorePath } = createCronStoreHarness({ prefix: "player-one-cron-param-refusal-" });
installCronTestHooks({ logger: noopLogger });

type RespondError = { code?: string; message?: string };

async function withCron<T>(run: (cron: CronService) => Promise<T>): Promise<T> {
  const store = await makeStorePath();
  const cron = new CronService({
    storePath: store.storePath,
    cronEnabled: true,
    log: noopLogger,
    enqueueSystemEvent: vi.fn(),
    requestSentryNow: vi.fn(),
    runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const, summary: "done" })) as never,
  });
  await cron.start();
  try {
    return await run(cron);
  } finally {
    cron.stop();
  }
}

const logGatewayError = vi.fn();

async function call(cron: CronService, method: string, params: Record<string, unknown>) {
  const respond = vi.fn();
  await cronHandlers[method]({
    params: params as never,
    respond: respond as never,
    context: {
      cron,
      logGateway: { info: vi.fn(), warn: vi.fn(), error: logGatewayError },
    } as never,
    client: null as never,
    req: { type: "req", id: "req-1", method },
    isWebchatConnect: () => false,
  });
  const [ok, result, error] = (respond.mock.calls[0] ?? []) as [boolean, unknown, RespondError | undefined];
  return { ok, result, code: error?.code ?? "", message: error?.message ?? "" };
}

function addParams(overrides: Record<string, unknown> = {}) {
  return {
    name: "param-refusal",
    enabled: true,
    schedule: { kind: "cron", expr: "0 3 1 1 *" },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "say hello" },
    delivery: { mode: "none" },
    ...overrides,
  };
}

beforeEach(() => {
  logGatewayError.mockClear();
});

describe("cron.add with a webhook destination that is not a URL", () => {
  /** The sentence the service throws, exactly as the probe read it. */
  const REFUSAL = "cron webhook delivery requires delivery.to to be a valid http(s) URL";

  it("answers INVALID_REQUEST with the sentence and no stringified Error prefix", async () => {
    const result = await withCron((cron) =>
      call(cron, "cron.add", addParams({ delivery: { mode: "webhook", to: "not-a-url" } })),
    );

    expect(result.ok).toBe(false);
    expect(result.code).toBe("INVALID_REQUEST");
    expect(result.message).toBe(REFUSAL);
    expect(result.message).not.toContain("Error: ");
    expect(result.code).not.toBe("UNAVAILABLE");
  });

  it("raises nothing at error level, because it never reaches the generic wrapper", async () => {
    // The probe's second reading on the same call: `ERROR {"subsystem":"gateway"}
    // request handler failed: Error: cron webhook delivery ...`. That line comes
    // from the wrapper around a rethrow, so the handler answering is the whole
    // fix -- assert it answers rather than throws.
    await expect(
      withCron((cron) => call(cron, "cron.add", addParams({ delivery: { mode: "webhook", to: "not-a-url" } }))),
    ).resolves.toMatchObject({ ok: false, code: "INVALID_REQUEST" });
    expect(logGatewayError).not.toHaveBeenCalled();
  });

  it("still accepts a webhook destination that is a URL", async () => {
    const result = await withCron((cron) =>
      call(cron, "cron.add", addParams({ delivery: { mode: "webhook", to: "https://example.invalid/hook" } })),
    );

    expect(result.ok).toBe(true);
    expect(result.result).toMatchObject({ delivery: { mode: "webhook", to: "https://example.invalid/hook" } });
  });
});

describe("the rest of the cron parameter-refusal family", () => {
  it("answers INVALID_REQUEST when a main-session job carries an agent-turn payload", async () => {
    const result = await withCron((cron) =>
      call(cron, "cron.add", addParams({ sessionTarget: "main", payload: { kind: "agentTurn", message: "hi" } })),
    );

    expect(result.ok).toBe(false);
    expect(result.code).toBe("INVALID_REQUEST");
    expect(result.message).toBe('main cron jobs require payload.kind="systemEvent"');
    expect(result.message).not.toContain("Error: ");
  });

  it("answers INVALID_REQUEST when an update sets a failure destination that is not a URL", async () => {
    const result = await withCron(async (cron) => {
      const added = await call(cron, "cron.add", addParams());
      expect(added.ok).toBe(true);
      const jobId = (added.result as { id: string }).id;
      return await call(cron, "cron.update", {
        id: jobId,
        patch: {
          delivery: {
            mode: "webhook",
            to: "https://example.invalid/hook",
            failureDestination: { mode: "webhook", to: "nope" },
          },
        },
      });
    });

    expect(result.ok).toBe(false);
    expect(result.code).toBe("INVALID_REQUEST");
    expect(result.message).toBe(
      "cron failure destination webhook requires delivery.failureDestination.to to be a valid http(s) URL",
    );
    expect(logGatewayError).not.toHaveBeenCalled();
  });

  it("leaves a real fault to the generic wrapper", async () => {
    // The catch is the parameter family, not every throw: a store fault is
    // still an unavailable service and must not be relabelled as bad input.
    const cron = { add: vi.fn().mockRejectedValue(new Error("cron store unavailable")), list: vi.fn() };
    await expect(call(cron as never, "cron.add", addParams())).rejects.toThrow("cron store unavailable");
  });
});
