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

function addJob(params: Record<string, unknown>) {
  const respond = vi.fn();
  return {
    respond,
    run: async () =>
      await cronHandlers["cron.add"]({
        params,
        respond: respond as never,
        context: {
          cron: { add: addMock },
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

describe("cron.add delivery preflight", () => {
  beforeEach(() => {
    checkCronDeliveryResolvableMock.mockReset().mockResolvedValue({ ok: true });
    addMock.mockReset().mockResolvedValue({ id: "job-1", name: "weekly summary" });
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
