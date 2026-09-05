/**
 * The cron RPC's operator log lines name their own action AND their own job.
 *
 * The v0.3.193 shakedown filed `cron.update logs "job created"` (N10). It does
 * not: `cron.add` logs `cron: job created`, `cron.update` logs
 * `cron: job updated` and `cron.remove` logs `cron: job removed`, and the run's
 * own gateway log shows exactly that -- three adds, two updates, two removes,
 * each with the matching line. The finding was a MIS-READ, and the reason it
 * was misreadable is what these pins close: the jobId travelled as a structured
 * field that the operator log renderer drops, so three `cron: job created`
 * lines were indistinguishable from three lines about one job.
 *
 * So the pins are two: each action's wording (the regression guard the finding
 * asked for) and the jobId in the rendered message (the legibility gap that
 * produced the finding).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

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
const listMock = vi.fn();
const updateMock = vi.fn();
const removeMock = vi.fn();
const infoMock = vi.fn();

const STORED_JOB = {
  id: "job-abc",
  name: "weekly summary",
  enabled: true,
  createdAtMs: 1,
  updatedAtMs: 1,
  schedule: { kind: "cron", expr: "0 9 * * 1" },
  sessionTarget: "isolated",
  payload: { kind: "agentTurn", message: "summarise the week" },
  delivery: { mode: "announce", channel: "telegram", to: "12345" },
  state: {},
};

function context() {
  return {
    cron: { add: addMock, list: listMock, update: updateMock, remove: removeMock },
    logGateway: { info: infoMock },
  } as never;
}

async function call(method: "cron.add" | "cron.update" | "cron.remove", params: Record<string, unknown>) {
  const respond = vi.fn();
  await cronHandlers[method]({
    params,
    respond: respond as never,
    context: context(),
    client: null,
    req: { type: "req", id: "req-1", method },
    isWebchatConnect: () => false,
  });
  return respond;
}

/** Every line the handler logged, as the operator log renders it: message only. */
function loggedMessages(): string[] {
  return infoMock.mock.calls.map((args) => String(args[0]));
}

describe("cron RPC operator log lines", () => {
  beforeEach(() => {
    addMock.mockReset().mockResolvedValue({ ...STORED_JOB });
    listMock.mockReset().mockResolvedValue([STORED_JOB]);
    updateMock.mockReset().mockResolvedValue({ ...STORED_JOB });
    removeMock.mockReset().mockResolvedValue({ removed: true });
    infoMock.mockReset();
  });

  it("cron.add says created, and names the job it created", async () => {
    const respond = await call("cron.add", {
      name: "weekly summary",
      enabled: true,
      schedule: { kind: "cron", expr: "0 9 * * 1" },
      sessionTarget: "isolated",
      payload: { kind: "agentTurn", message: "summarise the week" },
      delivery: { mode: "announce", channel: "telegram", to: "12345" },
    });
    expect(respond.mock.calls[0]?.[0]).toBe(true);
    const messages = loggedMessages();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("cron: job created");
    expect(messages[0]).toContain("job-abc");
  });

  it("cron.update says updated -- NOT created -- and names the job", async () => {
    // The N10 regression guard. `created` here would be the reported defect.
    const respond = await call("cron.update", { jobId: "job-abc", patch: { enabled: false } });
    expect(respond.mock.calls[0]?.[0]).toBe(true);
    const messages = loggedMessages();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("cron: job updated");
    expect(messages[0]).not.toContain("created");
    expect(messages[0]).toContain("job-abc");
  });

  it("cron.remove says removed, and names the job", async () => {
    const respond = await call("cron.remove", { jobId: "job-abc" });
    expect(respond.mock.calls[0]?.[0]).toBe(true);
    const messages = loggedMessages();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("cron: job removed");
    expect(messages[0]).toContain("job-abc");
  });

  it("logs nothing when there was no job to remove", async () => {
    // The control: the lines are consequences, not announcements of intent.
    removeMock.mockResolvedValue({ removed: false });
    await call("cron.remove", { jobId: "job-abc" });
    expect(loggedMessages()).toEqual([]);
  });
});
