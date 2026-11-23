import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The 0.3.194 shakedown's N3, pinned at the RPC.
 *
 * Two separate faults sat behind one sentence in that report:
 *
 *  1. `cron.update` validates against an anyOf of `{ id, patch }` and
 *     `{ jobId, patch }`, and ajv reported both branches' failures at once, so
 *     a call naming `id` and forgetting the `patch` wrapper answered
 *     "must have required property 'jobId'; at root: unexpected property 'id'".
 *     The lane read that as "id is rejected" and changed the wrong thing.
 *  2. A patch that normalises to nothing -- `{ patch: { model: "x" } }`, because
 *     the legacy top-level agent-turn fields are stripped once copied into a
 *     payload and a payload-less patch has nothing to copy them into -- reached
 *     the store as `{}` and answered ok with the job untouched.
 *
 * These drive the real handlers, not the validators, because the second fault
 * lives past the validator and only the handler can be observed refusing it.
 */

const checkCronDeliveryResolvableMock = vi.fn();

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

const listMock = vi.fn();
const updateMock = vi.fn();
const removeMock = vi.fn();
const enqueueRunMock = vi.fn();

const STORED_JOB = {
  id: "job-1",
  name: "weekly summary",
  enabled: true,
  createdAtMs: 1,
  updatedAtMs: 1,
  schedule: { kind: "cron", expr: "0 9 * * 1" },
  sessionTarget: "isolated",
  wakeMode: "now",
  payload: { kind: "agentTurn", message: "summarise the week" },
  state: {},
};

async function call(method: string, params: unknown) {
  const respond = vi.fn();
  await cronHandlers[method]({
    params: params as never,
    respond: respond as never,
    context: {
      cron: {
        list: listMock,
        update: updateMock,
        remove: removeMock,
        enqueueRun: enqueueRunMock,
      },
      logGateway: { info: vi.fn() },
    } as never,
    client: null,
    req: { type: "req", id: "req-1", method },
    isWebchatConnect: () => false,
  });
  const [ok, payload, error] = (respond.mock.calls[0] ?? []) as [boolean, unknown, RespondError | undefined];
  return { ok, payload, message: error?.message ?? "", code: error?.code ?? "" };
}

beforeEach(() => {
  vi.clearAllMocks();
  listMock.mockResolvedValue([STORED_JOB]);
  updateMock.mockResolvedValue(STORED_JOB);
  removeMock.mockResolvedValue({ ok: true, removed: true });
  enqueueRunMock.mockResolvedValue({ ok: true });
  checkCronDeliveryResolvableMock.mockResolvedValue({ ok: true });
});

describe("cron.update param refusals", () => {
  it("refuses the cron.add shape without blaming the selector the caller supplied", async () => {
    // Verbatim from the shakedown's own wire log (run.log:1131).
    const res = await call("cron.update", { id: "job-1", payload: { kind: "agentTurn", message: "second pass" } });
    expect(res.ok).toBe(false);
    expect(res.code).toBe("INVALID_REQUEST");
    expect(res.message).toContain(
      "expected { 'id' or 'jobId', 'patch', optional: 'makerSessionKey', 'parentJobs', 'parentJobMakers' }",
    );
    expect(res.message).toContain("must have required property 'patch'");
    expect(res.message).toContain("unexpected property 'payload'");
    expect(res.message).not.toContain("required property 'jobId'");
    expect(res.message).not.toContain("unexpected property 'id'");
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("refuses a patch the normaliser empties instead of answering ok", async () => {
    // A model pin belongs under patch.payload; at the patch root it is stripped,
    // and the store used to be handed `{}`.
    const res = await call("cron.update", { id: "job-1", patch: { model: "claude-opus-5" } });
    expect(res.ok).toBe(false);
    expect(res.code).toBe("INVALID_REQUEST");
    expect(res.message).toContain("patch would change nothing");
    expect(res.message).toContain("'model' is not a job field at the patch root");
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("refuses an empty patch", async () => {
    const res = await call("cron.update", { id: "job-1", patch: {} });
    expect(res.ok).toBe(false);
    expect(res.message).toContain("patch is empty and would change nothing");
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("refuses both selectors at once, and says which to send", async () => {
    const res = await call("cron.update", { id: "job-1", jobId: "job-1", patch: { enabled: false } });
    expect(res.ok).toBe(false);
    expect(res.message).toContain("supply exactly one of 'id' or 'jobId', not both");
    expect(updateMock).not.toHaveBeenCalled();
  });

  // The control: every shape that worked before still works, and reaches the
  // store with the same patch it always did.
  it("still accepts id and jobId alike", async () => {
    const byId = await call("cron.update", { id: "job-1", patch: { enabled: false } });
    expect(byId.ok).toBe(true);
    expect(updateMock).toHaveBeenLastCalledWith("job-1", { enabled: false });

    const byJobId = await call("cron.update", { jobId: "job-2", patch: { enabled: true } });
    expect(byJobId.ok).toBe(true);
    expect(updateMock).toHaveBeenLastCalledWith("job-2", { enabled: true });
  });

  it("still accepts the legacy top-level message, which the normaliser turns into a payload", async () => {
    const res = await call("cron.update", { id: "job-1", patch: { message: "new brief" } });
    expect(res.ok).toBe(true);
    expect(updateMock).toHaveBeenLastCalledWith("job-1", { payload: { kind: "agentTurn", message: "new brief" } });
  });

  it("still accepts a payload-scoped model clear", async () => {
    const res = await call("cron.update", { id: "job-1", patch: { payload: { kind: "agentTurn", model: null } } });
    expect(res.ok).toBe(true);
    expect(updateMock).toHaveBeenLastCalledWith("job-1", { payload: { kind: "agentTurn", model: null } });
  });
});

describe("cron.remove and cron.run param refusals", () => {
  it("names the shape rather than one branch of the union", async () => {
    const res = await call("cron.remove", { id: "job-1", force: true });
    expect(res.ok).toBe(false);
    expect(res.message).toContain("expected { 'id' or 'jobId' }");
    expect(res.message).toContain("unexpected property 'force'");
    expect(res.message).not.toContain("required property 'jobId'");
    expect(removeMock).not.toHaveBeenCalled();
  });

  it("names the alternation when no job is named at all", async () => {
    const res = await call("cron.run", {});
    expect(res.ok).toBe(false);
    expect(res.message).toContain("expected { 'id' or 'jobId', optional: 'mode' }");
    expect(res.message).toContain("must have required property 'id' or 'jobId'");
    expect(enqueueRunMock).not.toHaveBeenCalled();
  });

  it("still accepts both selectors on remove and run", async () => {
    expect((await call("cron.remove", { jobId: "job-1" })).ok).toBe(true);
    expect(removeMock).toHaveBeenLastCalledWith("job-1");
    expect((await call("cron.run", { id: "job-1", mode: "force" })).ok).toBe(true);
    expect(enqueueRunMock).toHaveBeenLastCalledWith("job-1", "force");
  });
});

describe("cron.add param refusals", () => {
  it("names the root shape so a misplaced key is obvious", async () => {
    const res = await call("cron.add", {
      projectId: "proj-1",
      name: "probe",
      schedule: { kind: "every", everyMs: 60_000 },
      sessionTarget: "isolated",
      wakeMode: "now",
      payload: { kind: "agentTurn", message: "tick" },
    });
    expect(res.ok).toBe(false);
    expect(res.message).toContain("invalid cron.add params: expected {");
    expect(res.message).toContain("'name', 'schedule', 'sessionTarget', 'wakeMode', 'payload'");
    expect(res.message).toContain("unexpected property 'projectId'");
  });
});
