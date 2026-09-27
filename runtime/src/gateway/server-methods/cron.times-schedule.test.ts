/**
 * A `times` schedule on the wire: the schema holds the stored form, the
 * normalizer turns what a caller meant into it, and a schedule that cannot run
 * is refused in one sentence naming the fix -- not as a complaint from every
 * branch of the schedule union, which is what ajv alone would say.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { validateCronAddParams, validateCronUpdateParams } from "../protocol/index.js";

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
  return { ok, code: error?.code ?? "", message: error?.message ?? "" };
}

function addParams(schedule: Record<string, unknown>) {
  return {
    name: "twice a day",
    enabled: true,
    schedule,
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "check in" },
    delivery: { mode: "none" },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  listMock.mockResolvedValue([]);
  addMock.mockImplementation(async (job: Record<string, unknown>) => ({ id: "job-1", ...job }));
  updateMock.mockImplementation(async (id: string) => ({ id }));
});

describe("the times schedule in the wire schema", () => {
  const canonical = { kind: "times", times: ["08:00", "17:30"], days: ["mon", "fri"], tz: "Europe/Malta" };

  it("accepts the stored form on cron.add and in a cron.update patch", () => {
    expect(validateCronAddParams(addParams(canonical))).toBe(true);
    expect(validateCronAddParams(addParams({ kind: "times", times: ["08:00"] }))).toBe(true);
    expect(validateCronUpdateParams({ id: "job-1", patch: { schedule: canonical } })).toBe(true);
  });

  it.each([
    ["no times", { kind: "times", times: [] }],
    ["an unpadded time", { kind: "times", times: ["8:00"] }],
    ["an hour past 23", { kind: "times", times: ["24:00"] }],
    ["a repeated time", { kind: "times", times: ["08:00", "08:00"] }],
    [
      "25 times",
      {
        kind: "times",
        times: Array.from({ length: 25 }, (_, i) => `${String(i % 24).padStart(2, "0")}:${i < 24 ? "00" : "30"}`),
      },
    ],
    ["a weekday number (the normalizer turns those into names)", { kind: "times", times: ["08:00"], days: [1] }],
    ["an unknown weekday", { kind: "times", times: ["08:00"], days: ["someday"] }],
    ["no weekdays", { kind: "times", times: ["08:00"], days: [] }],
    ["a stagger, which does not apply", { kind: "times", times: ["08:00"], staggerMs: 0 }],
    ["an anchor, which does not apply", { kind: "times", times: ["08:00"], anchorMs: 0 }],
  ])("refuses %s", (_label, schedule) => {
    expect(validateCronAddParams(addParams(schedule))).toBe(false);
  });
});

describe("cron.add with a times schedule", () => {
  it("hands the service the canonical form of what the caller meant", async () => {
    const result = await call(
      "cron.add",
      addParams({ kind: "Times", times: ["17:30", "8:00"], days: [5, 1, 2, 3, 4], tz: " Europe/Malta " }),
    );

    expect(result.ok).toBe(true);
    expect(addMock).toHaveBeenCalledTimes(1);
    expect(addMock.mock.calls[0]?.[0]).toMatchObject({
      schedule: {
        kind: "times",
        times: ["08:00", "17:30"],
        days: ["mon", "tue", "wed", "thu", "fri"],
        tz: "Europe/Malta",
      },
    });
  });

  it("infers the kind from a times list, and stores every day as no weekday filter", async () => {
    await call("cron.add", addParams({ times: ["09:00"], days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] }));

    expect(addMock.mock.calls[0]?.[0]?.schedule).toEqual({ kind: "times", times: ["09:00"] });
  });

  it.each([
    [{ kind: "times", times: ["08:00", "25:00"] }, 'schedule.times: "25:00" is not a time of day'],
    [{ kind: "times", times: ["08:00"], days: ["someday"] }, 'schedule.days: "someday" is not a weekday'],
    [{ kind: "times", times: ["08:00"], tz: "Mars/Olympus" }, 'schedule.tz: "Mars/Olympus" is not a timezone'],
    [
      { kind: "times", times: ["08:00"], staggerMs: 0 },
      'schedule kind "times" takes only times, days and tz, not staggerMs',
    ],
  ])("refuses %j in one sentence naming the fix", async (schedule, sentence) => {
    const result = await call("cron.add", addParams(schedule));

    expect(result.ok).toBe(false);
    expect(result.code).toBe("INVALID_REQUEST");
    expect(result.message.startsWith(`invalid cron.add params: ${sentence}`)).toBe(true);
    // No complaints about the at / every / cron shapes the caller never meant.
    expect(result.message).not.toMatch(/everyMs|expr|must match a schema in anyOf/);
    expect(addMock).not.toHaveBeenCalled();
  });
});

describe("cron.update to a times schedule", () => {
  it("hands the service the canonical form", async () => {
    const result = await call("cron.update", {
      id: "job-1",
      patch: { schedule: { kind: "times", times: ["18:00", "07:45"], days: ["sat", "sun"] } },
    });

    expect(result.ok).toBe(true);
    expect(updateMock).toHaveBeenCalledWith("job-1", {
      schedule: { kind: "times", times: ["07:45", "18:00"], days: ["sat", "sun"] },
    });
  });

  it("refuses an unreadable time in one sentence and changes nothing", async () => {
    const result = await call("cron.update", { id: "job-1", patch: { schedule: { kind: "times", times: ["noon"] } } });

    expect(result.code).toBe("INVALID_REQUEST");
    expect(result.message.startsWith('invalid cron.update params: schedule.times: "noon" is not a time of day')).toBe(
      true,
    );
    expect(updateMock).not.toHaveBeenCalled();
  });
});
