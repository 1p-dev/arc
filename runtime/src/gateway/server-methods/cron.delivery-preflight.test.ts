import { beforeEach, describe, expect, it, vi } from "vitest";

const checkCronDeliveryResolvableMock = vi.fn();
const addMock = vi.fn();

vi.mock("../../cron/delivery-preflight.js", () => ({
  checkCronDeliveryResolvable: (...args: unknown[]) => checkCronDeliveryResolvableMock(...args),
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

type RespondError = { code?: string; message?: string };
type RespondCall = [boolean, unknown?, RespondError?];

const listMock = vi.fn();
const updateMock = vi.fn();

function addJob(params: Record<string, unknown>) {
  const respond = vi.fn();
  return {
    respond,
    run: async () =>
      await cronHandlers["cron.add"]({
        params,
        respond: respond as never,
        context: {
          cron: { add: addMock, list: listMock, update: updateMock },
          logGateway: { info: vi.fn() },
        } as never,
        client: null,
        req: { type: "req", id: "req-1", method: "cron.add" },
        isWebchatConnect: () => false,
      }),
  };
}

const WEEKLY_SUMMARY = {
  name: "weekly summary",
  enabled: true,
  schedule: { kind: "cron", expr: "0 9 * * 1" },
  sessionTarget: "isolated",
  payload: { kind: "agentTurn", message: "summarise the week" },
};

function updateJob(patch: Record<string, unknown>) {
  const respond = vi.fn();
  return {
    respond,
    run: async () =>
      await cronHandlers["cron.update"]({
        params: { jobId: "job-1", patch },
        respond: respond as never,
        context: {
          cron: { add: addMock, list: listMock, update: updateMock },
          logGateway: { info: vi.fn() },
        } as never,
        client: null,
        req: { type: "req", id: "req-2", method: "cron.update" },
        isWebchatConnect: () => false,
      }),
  };
}

const STORED_JOB = {
  id: "job-1",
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

/** A task created in a chat: bound there, and with no channel of its own. */
const CHAT_BOUND_JOB = {
  ...STORED_JOB,
  sessionTarget: "session:agent:main:webchat:abc",
  sessionKey: "agent:main:webchat:abc",
  delivery: undefined,
};

describe("cron.add delivery preflight", () => {
  beforeEach(() => {
    checkCronDeliveryResolvableMock.mockReset().mockResolvedValue({ ok: true });
    addMock.mockReset().mockResolvedValue({ id: "job-1", name: "weekly summary" });
    listMock.mockReset().mockResolvedValue([STORED_JOB]);
    updateMock.mockReset().mockResolvedValue({ ...STORED_JOB });
  });

  it("refuses a task that has nowhere to deliver, and creates nothing", async () => {
    // #482: the person asking for the task is present at this moment and
    // nowhere later, so this is the only place the refusal can reach them.
    checkCronDeliveryResolvableMock.mockResolvedValue({
      ok: false,
      reason: "this task has nowhere to deliver: Channel is required when multiple channels…",
    });

    const { respond, run } = addJob(WEEKLY_SUMMARY);
    await run();

    const [ok, , error] = respond.mock.calls[0] as RespondCall;
    expect(ok).toBe(false);
    expect(error?.message).toContain("nowhere to deliver");
    expect(addMock).not.toHaveBeenCalled();
  });

  it("creates a task whose delivery resolves", async () => {
    const { respond, run } = addJob(WEEKLY_SUMMARY);
    await run();

    const [ok, payload] = respond.mock.calls[0] as RespondCall;
    expect(ok).toBe(true);
    expect((payload as { id?: string }).id).toBe("job-1");
    expect(addMock).toHaveBeenCalledTimes(1);
  });

  it("checks the job as normalised, not as it arrived", async () => {
    // The delivery being checked is the one normalisation just invented for an
    // unbound task; checking the raw params would check nothing at all.
    const { run } = addJob(WEEKLY_SUMMARY);
    await run();

    expect(checkCronDeliveryResolvableMock).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "main",
        job: expect.objectContaining({ delivery: { mode: "announce" } }),
      }),
    );
  });
});

describe("cron.update delivery preflight", () => {
  beforeEach(() => {
    checkCronDeliveryResolvableMock.mockReset().mockResolvedValue({ ok: true });
    addMock.mockReset();
    listMock.mockReset().mockResolvedValue([STORED_JOB]);
    updateMock.mockReset().mockResolvedValue({ ...STORED_JOB });
  });

  it("refuses an edit that leaves the task with nowhere to deliver", async () => {
    // The same defect through a different door: a task edited into the
    // unresolvable shape must be refused exactly like one created in it.
    checkCronDeliveryResolvableMock.mockResolvedValue({
      ok: false,
      reason: "this task has nowhere to deliver: Channel is required…",
    });

    listMock.mockResolvedValue([CHAT_BOUND_JOB]);

    const { respond, run } = updateJob({ delivery: { mode: "announce" } });
    await run();

    const [ok, , error] = respond.mock.calls[0] as RespondCall;
    expect(ok).toBe(false);
    expect(error?.message).toContain("nowhere to deliver");
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("checks the job as it would be after the patch, not as it is stored", async () => {
    listMock.mockResolvedValue([CHAT_BOUND_JOB]);

    await updateJob({ delivery: { mode: "announce" } }).run();

    const checkedJob = checkCronDeliveryResolvableMock.mock.calls[0]?.[0]?.job as {
      delivery?: { mode?: unknown; channel?: unknown };
      sessionKey?: string;
    };
    // Stored: no delivery at all. Patched: announce with no channel named --
    // which is the shape that has nowhere to go from a web chat.
    expect(checkedJob.delivery?.mode).toBe("announce");
    expect(checkedJob.delivery?.channel ?? null).toBeNull();
    expect(checkedJob.sessionKey).toBe("agent:main:webchat:abc");
  });

  it("leaves an edit that does not restate the destination alone", async () => {
    // Renaming a task saved before this check existed must not fail on a
    // destination it has carried all along.
    const { respond, run } = updateJob({ name: "weekly summary (renamed)" });
    await run();

    const [ok] = respond.mock.calls[0] as RespondCall;
    expect(ok).toBe(true);
    expect(checkCronDeliveryResolvableMock).not.toHaveBeenCalled();
    expect(updateMock).toHaveBeenCalledTimes(1);
  });

  it("applies an edit whose destination still resolves", async () => {
    const { respond, run } = updateJob({ delivery: { channel: "email", to: "ops@example.com" } });
    await run();

    const [ok] = respond.mock.calls[0] as RespondCall;
    expect(ok).toBe(true);
    expect(checkCronDeliveryResolvableMock).toHaveBeenCalledTimes(1);
    expect(updateMock).toHaveBeenCalledTimes(1);
  });
});
