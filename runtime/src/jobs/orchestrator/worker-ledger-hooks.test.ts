/**
 * The worker-ledger hooks . No test of any kind until
 * chunk 19 moved it, and it is the wiring that makes the ledger the authority
 * on how a worker ended.
 *
 * Three things it does, and each one's failure has been seen live:
 *   - `before_model_resolve` keeps a worker session's claim marked live, so
 *     the fifteen-minute reaper does not mistake a working worker for a dead
 *     one.
 *   - `subagent_ended` writes the ledger verdict and THEN releases the claim
 *     (#502). The order matters -- the release reads the row that write just
 *     made -- and the two are guarded separately, because a release failure
 *     must not cost the ledger its record.
 *   - The startup prune and reap run ONCE per process. The reap is #112: rows
 *     still spawning or running belong to the previous runtime process and can
 *     never progress, so they are terminalised rather than resurfacing as
 *     phantom-active workers after every restart.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resumeWorkerSessionForActiveClaim: vi.fn(),
  markWorkerEndedFromHook: vi.fn(),
  pruneOldTerminalWorkerRuns: vi.fn(() => ({ deleted: 0, cutoff: "2026-05-01" })),
  reapStaleWorkerRuns: vi.fn(() => ({ reaped: 0 })),
  releaseClaimsForTerminalWorker: vi.fn(async () => [] as Array<{ jobId: string; taskId: string }>),
}));

vi.mock("../store/worker-ledger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/worker-ledger.js")>()),
  resumeWorkerSessionForActiveClaim: mocks.resumeWorkerSessionForActiveClaim,
  markWorkerEndedFromHook: mocks.markWorkerEndedFromHook,
  pruneOldTerminalWorkerRuns: mocks.pruneOldTerminalWorkerRuns,
  reapStaleWorkerRuns: mocks.reapStaleWorkerRuns,
}));

// The release is doubled here, which is what this suite is for: the hook's
// order, its guards and its once-per-process sweep. It therefore cannot see
// what the release DOES, and that gap is where #652 survived a first fix --
// `worker-ledger-hooks.wiring.test.ts` drives the real one for that reason.
vi.mock("./worker-terminal-release.js", () => ({
  releaseClaimsForTerminalWorker: mocks.releaseClaimsForTerminalWorker,
}));

const { installWorkerLedgerHooks } = await import("./worker-ledger-hooks.js");

const PRUNED = Symbol.for("easy.workerLedger.pruned");

type Handler = (event: unknown, ctx: { sessionKey?: string }) => void;

function fakeApi() {
  const handlers = new Map<string, Handler>();
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return {
    api: {
      on: (name: string, fn: Handler) => handlers.set(name, fn),
      logger,
      runtime: { sessionInput: { deliver: vi.fn(async () => ({ deliveryId: "d", status: "queued" })) } },
    } as never,
    handlers,
    logger,
  };
}

/** Let the release's floating promise settle. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

beforeEach(() => {
  vi.clearAllMocks();
  delete (globalThis as Record<PropertyKey, unknown>)[PRUNED];
  mocks.pruneOldTerminalWorkerRuns.mockReturnValue({ deleted: 0, cutoff: "2026-05-01" });
  mocks.reapStaleWorkerRuns.mockReturnValue({ reaped: 0 });
  mocks.releaseClaimsForTerminalWorker.mockResolvedValue([]);
});

afterEach(() => {
  delete (globalThis as Record<PropertyKey, unknown>)[PRUNED];
});

describe("installWorkerLedgerHooks", () => {
  it("registers exactly the two hooks the ledger needs", () => {
    const { api, handlers } = fakeApi();
    installWorkerLedgerHooks(api);
    expect([...handlers.keys()].toSorted()).toEqual(["before_model_resolve", "subagent_ended"]);
  });

  it("marks a worker session's claim live on every model resolve", () => {
    const { api, handlers } = fakeApi();
    installWorkerLedgerHooks(api);

    handlers.get("before_model_resolve")!({}, { sessionKey: "agent:worker:1" });
    expect(mocks.resumeWorkerSessionForActiveClaim).toHaveBeenCalledWith({
      workerSessionKey: "agent:worker:1",
    });
  });

  it("warns rather than throwing out of a model resolve", () => {
    const { api, handlers, logger } = fakeApi();
    installWorkerLedgerHooks(api);
    mocks.resumeWorkerSessionForActiveClaim.mockImplementation(() => {
      throw new Error("db locked");
    });

    expect(() => handlers.get("before_model_resolve")!({}, { sessionKey: "s" })).not.toThrow();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("worker resume update failed"));
  });

  it("writes the ledger verdict BEFORE releasing the claim", async () => {
    const order: string[] = [];
    mocks.markWorkerEndedFromHook.mockImplementation(() => void order.push("ledger"));
    mocks.releaseClaimsForTerminalWorker.mockImplementation(async () => {
      order.push("release");
      return [];
    });
    const { api, handlers } = fakeApi();
    installWorkerLedgerHooks(api);

    handlers.get("subagent_ended")!(
      { targetSessionKey: "agent:worker:1", outcome: "error", error: "boom" },
      {},
    );
    await settle();

    // The release READS the row that write just made.
    expect(order).toEqual(["ledger", "release"]);
    expect(mocks.releaseClaimsForTerminalWorker).toHaveBeenCalledWith({
      workerSessionKey: "agent:worker:1",
      hookOutcome: "error",
      hookError: "boom",
      // #652: the hook was the one caller that reached the release without a
      // session input, so the wake had nowhere to deliver and returned early.
      deliver: expect.any(Function),
    });
  });

  it("falls back to the event's reason when it carries no error", async () => {
    const { api, handlers } = fakeApi();
    installWorkerLedgerHooks(api);

    handlers.get("subagent_ended")!(
      { targetSessionKey: "agent:worker:1", outcome: "error", reason: "cancelled by operator" },
      {},
    );
    await settle();

    expect(mocks.releaseClaimsForTerminalWorker).toHaveBeenCalledWith(
      expect.objectContaining({ hookError: "cancelled by operator" }),
    );
  });

  it("still releases the claim when the ledger write throws", async () => {
    // Guarded separately on purpose: a ledger failure must not cost the job
    // layer its chance to free the task.
    mocks.markWorkerEndedFromHook.mockImplementation(() => {
      throw new Error("ledger write failed");
    });
    const { api, handlers, logger } = fakeApi();
    installWorkerLedgerHooks(api);

    handlers.get("subagent_ended")!({ targetSessionKey: "agent:worker:1", outcome: "error" }, {});
    await settle();

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("subagent_ended update failed"));
    expect(mocks.releaseClaimsForTerminalWorker).toHaveBeenCalledTimes(1);
  });

  it("warns rather than throwing when the release rejects", async () => {
    mocks.releaseClaimsForTerminalWorker.mockRejectedValue(new Error("release blew up"));
    const { api, handlers, logger } = fakeApi();
    installWorkerLedgerHooks(api);

    handlers.get("subagent_ended")!({ targetSessionKey: "agent:worker:1", outcome: "error" }, {});
    await settle();

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("task claim release failed"));
    // The ledger kept its record: the two are independent.
    expect(mocks.markWorkerEndedFromHook).toHaveBeenCalledTimes(1);
  });
});

describe("the startup sweep", () => {
  it("prunes terminal rows older than ninety days and reaps phantom-active ones", () => {
    mocks.pruneOldTerminalWorkerRuns.mockReturnValue({ deleted: 3, cutoff: "2026-06-01" });
    mocks.reapStaleWorkerRuns.mockReturnValue({ reaped: 2 });
    const { api, logger } = fakeApi();

    installWorkerLedgerHooks(api);

    expect(mocks.pruneOldTerminalWorkerRuns).toHaveBeenCalledWith(90);
    expect(mocks.reapStaleWorkerRuns).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("pruned 3 terminal rows"));
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining("reaped 2 phantom-active row(s)"),
    );
  });

  it("says nothing when there was nothing to prune or reap", () => {
    const { api, logger } = fakeApi();
    installWorkerLedgerHooks(api);
    expect(logger.info).not.toHaveBeenCalled();
  });

  it("runs the sweep ONCE per process, however often the hooks are installed", () => {
    // The plugin's register() runs several times per process. A second pass
    // must be a no-op here, never an error: a throw out of register takes the
    // whole boot down (deploy 63).
    installWorkerLedgerHooks(fakeApi().api);
    expect(() => installWorkerLedgerHooks(fakeApi().api)).not.toThrow();
    installWorkerLedgerHooks(fakeApi().api);
    installWorkerLedgerHooks(fakeApi().api);

    expect(mocks.pruneOldTerminalWorkerRuns).toHaveBeenCalledTimes(1);
    expect(mocks.reapStaleWorkerRuns).toHaveBeenCalledTimes(1);
  });

  it("still registers the hooks on a second install", () => {
    // The once-guard covers the sweep, not the wiring: the plugin loader
    // evaluates this module more than once and every evaluation must hook up.
    installWorkerLedgerHooks(fakeApi().api);
    const second = fakeApi();
    installWorkerLedgerHooks(second.api);
    expect([...second.handlers.keys()]).toHaveLength(2);
  });

  it("reaps even when the prune throws", () => {
    mocks.pruneOldTerminalWorkerRuns.mockImplementation(() => {
      throw new Error("prune failed");
    });
    const { api, logger } = fakeApi();
    installWorkerLedgerHooks(api);

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("prune failed"));
    expect(mocks.reapStaleWorkerRuns).toHaveBeenCalledTimes(1);
  });

  it("warns rather than throwing when the reap fails", () => {
    mocks.reapStaleWorkerRuns.mockImplementation(() => {
      throw new Error("reap failed");
    });
    const { api, logger } = fakeApi();
    expect(() => installWorkerLedgerHooks(api)).not.toThrow();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("startup reap failed"));
  });
});
