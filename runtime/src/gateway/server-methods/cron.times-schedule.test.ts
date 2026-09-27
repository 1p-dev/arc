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
  const canonical = {
    kind: "times",
    rules: [
      { days: ["mon"], times: ["14:00", "16:00"] },
      { days: ["thu"], times: ["13:00", "20:00"] },
    ],
    tz: "Europe/Malta",
  };
  const oneRule = (rule: Record<string, unknown>) => ({ kind: "times", rules: [rule] });

  it("accepts the stored form on cron.add and in a cron.update patch", () => {
    expect(validateCronAddParams(addParams(canonical))).toBe(true);
    expect(validateCronAddParams(addParams(oneRule({ times: ["08:00"] })))).toBe(true);
    expect(validateCronUpdateParams({ id: "job-1", patch: { schedule: canonical } })).toBe(true);
  });

  it.each([
    ["no rules", { kind: "times", rules: [] }],
    ["25 rules", { kind: "times", rules: Array.from({ length: 25 }, () => ({ times: ["08:00"] })) }],
    ["the flat shape (the normalizer turns it into a rule)", { kind: "times", times: ["08:00"] }],
    ["a rule with no times", oneRule({ times: [] })],
    ["an unpadded time", oneRule({ times: ["8:00"] })],
    ["an hour past 23", oneRule({ times: ["24:00"] })],
    ["a repeated time", oneRule({ times: ["08:00", "08:00"] })],
    [
      "25 times in a rule",
      oneRule({
        times: Array.from({ length: 25 }, (_, i) => `${String(i % 24).padStart(2, "0")}:${i < 24 ? "00" : "30"}`),
      }),
    ],
    ["a weekday number (the normalizer turns those into names)", oneRule({ days: [1], times: ["08:00"] })],
    ["an unknown weekday", oneRule({ days: ["someday"], times: ["08:00"] })],
    ["no weekdays", oneRule({ days: [], times: ["08:00"] })],
    ["a timezone inside a rule", oneRule({ times: ["08:00"], tz: "UTC" })],
    ["a stagger, which does not apply", { kind: "times", rules: [{ times: ["08:00"] }], staggerMs: 0 }],
    ["an anchor, which does not apply", { kind: "times", rules: [{ times: ["08:00"] }], anchorMs: 0 }],
  ])("refuses %s", (_label, schedule) => {
    expect(validateCronAddParams(addParams(schedule))).toBe(false);
  });
});

describe("cron.add with a times schedule", () => {
  it("hands the service the canonical form of what the caller meant", async () => {
    const result = await call(
      "cron.add",
      addParams({
        kind: "Times",
        rules: [
          { days: [1], times: ["16:00", "14:00"] },
          { days: ["Thu"], times: ["20:00", "13:00"] },
        ],
        tz: " Europe/Malta ",
      }),
    );

    expect(result.ok).toBe(true);
    expect(addMock).toHaveBeenCalledTimes(1);
    expect(addMock.mock.calls[0]?.[0]?.schedule).toEqual({
      kind: "times",
      rules: [
        { days: ["mon"], times: ["14:00", "16:00"] },
        { days: ["thu"], times: ["13:00", "20:00"] },
      ],
      tz: "Europe/Malta",
    });
  });

  it("takes a flat times and days, from before rules, as one rule, and every day as no filter", async () => {
    await call(
      "cron.add",
      addParams({ times: ["17:30", "8:00"], days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] }),
    );

    expect(addMock.mock.calls[0]?.[0]?.schedule).toEqual({ kind: "times", rules: [{ times: ["08:00", "17:30"] }] });
  });

  it.each([
    [
      { kind: "times", rules: [{ times: ["08:00"] }, { times: ["25:00"] }] },
      'schedule.rules[1].times: "25:00" is not a time of day',
    ],
    [
      { kind: "times", rules: [{ days: ["someday"], times: ["08:00"] }] },
      'schedule.rules[0].days: "someday" is not a weekday',
    ],
    [
      { kind: "times", rules: [{ times: ["08:00"] }], tz: "Mars/Olympus" },
      'schedule.tz: "Mars/Olympus" is not a timezone',
    ],
    [
      { kind: "times", rules: [{ times: ["08:00"] }], staggerMs: 0 },
      'schedule kind "times" takes only rules and tz, not staggerMs',
    ],
    [{ kind: "times", rules: [] }, "schedule.rules needs 1 to 24 rules"],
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
      patch: { schedule: { kind: "times", rules: [{ days: ["sat", "sun"], times: ["18:00", "07:45"] }] } },
    });

    expect(result.ok).toBe(true);
    expect(updateMock).toHaveBeenCalledWith("job-1", {
      schedule: { kind: "times", rules: [{ days: ["sat", "sun"], times: ["07:45", "18:00"] }] },
    });
  });

  it("refuses an unreadable time in one sentence and changes nothing", async () => {
    const result = await call("cron.update", {
      id: "job-1",
      patch: { schedule: { kind: "times", rules: [{ times: ["noon"] }] } },
    });

    expect(result.code).toBe("INVALID_REQUEST");
    expect(
      result.message.startsWith('invalid cron.update params: schedule.rules[0].times: "noon" is not a time of day'),
    ).toBe(true);
    expect(updateMock).not.toHaveBeenCalled();
  });
});
