/**
 * An impossible schedule answers as bad input, in one clean sentence.
 *
 * The 0.3.206 integration-4 probe was refused `0 0 31 2 *` correctly and read
 * the refusal as `errorCode=UNAVAILABLE errorMessage=Error: cron: schedule
 * expression "0 0 31 2 *" has no run in the next 5 years ...` (abnormality 2).
 * Two faults in one line: "service unavailable" is the wrong class for a typo
 * in a day of month, and the `Error: ` prefix is an exception object
 * stringified into a message field. The `createdBy` refusal added in the same
 * release answers `INVALID_REQUEST` with a sentence, and this one now matches
 * it, because the service throws a typed error the handler recognises.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CronScheduleUnreachableError } from "../../cron/service/jobs.js";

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

const IMPOSSIBLE_EXPR = "0 0 31 2 *";
/** The sentence the service throws, exactly as the probe read it. */
const REFUSAL =
  `cron: schedule expression "${IMPOSSIBLE_EXPR}" has no run in the next 5 years, so it can never fire. ` +
  `Check the day of month against the month (there is no 31 February).`;

const addMock = vi.fn();
const updateMock = vi.fn();
const listMock = vi.fn();

type RespondError = { code?: string; message?: string };

async function call(method: string, params: Record<string, unknown>) {
  const respond = vi.fn();
  await cronHandlers[method]({
    params: params as never,
    respond: respond as never,
    context: {
      cron: { add: addMock, update: updateMock, list: listMock },
      logGateway: { info: vi.fn() },
    } as never,
    client: null as never,
    req: { type: "req", id: "req-1", method },
    isWebchatConnect: () => false,
  });
  const [ok, , error] = (respond.mock.calls[0] ?? []) as [boolean, unknown, RespondError | undefined];
  return { ok, code: error?.code ?? "", message: error?.message ?? "", responded: respond.mock.calls.length };
}

function addParams(overrides: Record<string, unknown> = {}) {
  return {
    name: "impossible",
    enabled: true,
    schedule: { kind: "cron", expr: IMPOSSIBLE_EXPR },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "say hello" },
    delivery: { mode: "none" },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  listMock.mockResolvedValue([]);
  addMock.mockRejectedValue(new CronScheduleUnreachableError(REFUSAL));
  updateMock.mockRejectedValue(new CronScheduleUnreachableError(REFUSAL));
});

describe("cron.add with a schedule that can never fire", () => {
  it("answers INVALID_REQUEST with the sentence and no stringified Error prefix", async () => {
    const result = await call("cron.add", addParams());

    expect(result.ok).toBe(false);
    expect(result.code).toBe("INVALID_REQUEST");
    expect(result.message).toBe(REFUSAL);
    expect(result.message).not.toContain("Error: ");
  });

  it("leaves every other failure to the generic wrapper", async () => {
    // The handler recognises one refusal, not every throw: a store fault is
    // still an unavailable service and must not be relabelled as bad input.
    addMock.mockRejectedValue(new Error("cron store unavailable"));

    await expect(call("cron.add", addParams())).rejects.toThrow("cron store unavailable");
  });
});

describe("cron.update to a schedule that can never fire", () => {
  it("answers INVALID_REQUEST with the sentence", async () => {
    const result = await call("cron.update", {
      id: "job-1",
      patch: { schedule: { kind: "cron", expr: IMPOSSIBLE_EXPR } },
    });

    expect(result.ok).toBe(false);
    expect(result.code).toBe("INVALID_REQUEST");
    expect(result.message).toBe(REFUSAL);
    expect(result.message).not.toContain("Error: ");
  });

  it("answers the same way when the refusal is a re-enable", async () => {
    const result = await call("cron.update", { id: "job-1", patch: { enabled: true } });

    expect(result.ok).toBe(false);
    expect(result.code).toBe("INVALID_REQUEST");
    expect(result.message).toBe(REFUSAL);
  });
});
