import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HealthSummary, SlimHealthSummary } from "../../commands/health.js";
import { HEALTH_REFRESH_INTERVAL_MS } from "../server-constants.js";
import { healthHandlers } from "./health.js";
import type { GatewayRequestContext, GatewayRequestHandlerOptions } from "./types.js";

// The `status` half of this module pulls the whole status summary in; the
// `health` half under test never calls it.
vi.mock("../../commands/status.js", () => ({ getStatusSummary: vi.fn() }));

// The snapshot builder, for the tests below that run the real health cache
// (`server/health-state.ts`): each test hands it the snapshot to return, or a
// promise that stands for channel probes still running.
const getHealthSnapshotMock = vi.fn<(opts?: { probe?: boolean }) => Promise<HealthSummary>>();
vi.mock("../../commands/health.js", () => ({
  getHealthSnapshot: (opts?: { probe?: boolean }) => getHealthSnapshotMock(opts),
  toSlimHealth: (snap: HealthSummary): SlimHealthSummary =>
    ({ ok: true, ts: snap.ts, defaultAgentId: "main", agents: [] }) as unknown as SlimHealthSummary,
}));

const NOW = Date.parse("2026-10-18T12:00:00Z");

const snapshotAt = (ts: number) => ({ ok: true, ts, durationMs: 0, agents: [] }) as unknown as HealthSummary;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** Let every settled promise run its callbacks. */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * The `health` RPC serves the cached snapshot for one period of the channel
 * health check (`HEALTH_REFRESH_INTERVAL_MS`, five minutes since 2026-10-18),
 * because the cache is current for as long as that job keeps it warm. A
 * one-minute window of its own was tried the same day and reverted: it made
 * every new connection's call wait for channel probes for four minutes in five.
 */
describe("health RPC cache window", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const snapshotAged = (ageMs: number) => snapshotAt(NOW - ageMs);

  async function callHealth(params: {
    cached: HealthSummary | null;
    probe?: boolean;
    refresh?: (opts?: { probe?: boolean }) => Promise<HealthSummary>;
  }) {
    const fresh = snapshotAged(0);
    const respond = vi.fn<GatewayRequestHandlerOptions["respond"]>();
    const refreshHealthSnapshot = vi.fn(params.refresh ?? (async () => fresh));
    const logHealth = { error: vi.fn<(message: string) => void>() };
    const context: Pick<GatewayRequestContext, "getHealthCache" | "refreshHealthSnapshot" | "logHealth"> = {
      getHealthCache: () => params.cached,
      refreshHealthSnapshot,
      logHealth,
    };
    await healthHandlers.health({
      req: { type: "req", id: "health-1", method: "health" },
      params: params.probe ? { probe: true } : {},
      client: null,
      isWebchatConnect: () => false,
      respond,
      context: context as GatewayRequestContext,
    });
    return { respond, refreshHealthSnapshot, logHealth, fresh };
  }

  // 60_000 and 120_000 are the ages the reverted one-minute window refused.
  it.each([0, 30_000, 60_000, 120_000, HEALTH_REFRESH_INTERVAL_MS - 1])(
    "answers from a snapshot %i ms old without waiting, and refreshes it in the background",
    async (ageMs) => {
      const cached = snapshotAged(ageMs);
      // A refresh that never settles: the answer must not wait for it.
      const { respond, refreshHealthSnapshot } = await callHealth({ cached, refresh: () => new Promise(() => {}) });

      expect(respond).toHaveBeenCalledTimes(1);
      expect(respond).toHaveBeenCalledWith(true, cached, undefined, { cached: true });
      expect(refreshHealthSnapshot).toHaveBeenCalledTimes(1);
      expect(refreshHealthSnapshot).toHaveBeenCalledWith({ probe: false });
    },
  );

  // Past one period the job has missed its run (or has not finished it), so the
  // cache is no longer current and the call waits for a new snapshot.
  it.each([HEALTH_REFRESH_INTERVAL_MS, 2 * HEALTH_REFRESH_INTERVAL_MS])(
    "waits for a fresh snapshot once the cached one is %i ms old",
    async (ageMs) => {
      const { respond, refreshHealthSnapshot, fresh } = await callHealth({ cached: snapshotAged(ageMs) });

      expect(refreshHealthSnapshot).toHaveBeenCalledTimes(1);
      expect(refreshHealthSnapshot).toHaveBeenCalledWith({ probe: false });
      expect(respond).toHaveBeenCalledTimes(1);
      expect(respond).toHaveBeenCalledWith(true, fresh, undefined);
    },
  );

  it("waits for a fresh snapshot when nothing is cached yet", async () => {
    const { respond, fresh } = await callHealth({ cached: null });

    expect(respond).toHaveBeenCalledWith(true, fresh, undefined);
  });

  it("waits for a probed snapshot when the caller asks for a probe, however fresh the cache", async () => {
    const { respond, refreshHealthSnapshot, fresh } = await callHealth({ cached: snapshotAged(0), probe: true });

    expect(refreshHealthSnapshot).toHaveBeenCalledWith({ probe: true });
    expect(respond).toHaveBeenCalledWith(true, fresh, undefined);
  });

  it("answers UNAVAILABLE when the refresh it waited for fails", async () => {
    const { respond } = await callHealth({
      cached: snapshotAged(HEALTH_REFRESH_INTERVAL_MS),
      refresh: async () => {
        throw new Error("probe down");
      },
    });

    expect(respond).toHaveBeenCalledWith(false, undefined, expect.objectContaining({ code: "UNAVAILABLE" }));
  });
});

/**
 * What `1p health`, `1p status --all` and `1p gateway status` meet: a new
 * connection, whose connect has just started a probed refresh
 * (`ws-connection/message-handler.ts`, after hello-ok), followed at once by a
 * `health` call. A call that waits joins the refresh already in flight, whatever
 * it asked for, so it waits for every channel probe. These run the real health
 * cache, so they would catch a window that makes that wait the usual case.
 */
describe("health RPC on a new connection, against the real health cache", () => {
  beforeEach(() => {
    vi.resetModules();
    getHealthSnapshotMock.mockReset();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function connectThenHealth(cacheAgeMs: number) {
    const healthState = await import("../server/health-state.js");
    const { healthHandlers: handlers } = await import("./health.js");

    // The channel health check's last run.
    const lastRun = snapshotAt(NOW);
    getHealthSnapshotMock.mockResolvedValueOnce(lastRun);
    await healthState.refreshGatewayHealthSnapshot({ probe: true });
    vi.setSystemTime(NOW + cacheAgeMs);

    // The connect's probed refresh: its channel probes are still running.
    const probes = deferred<HealthSummary>();
    getHealthSnapshotMock.mockReturnValueOnce(probes.promise);
    void healthState.refreshGatewayHealthSnapshot({ probe: true });

    const respond = vi.fn<GatewayRequestHandlerOptions["respond"]>();
    const call = handlers.health({
      req: { type: "req", id: "health-1", method: "health" },
      params: {},
      client: null,
      isWebchatConnect: () => false,
      respond,
      context: {
        getHealthCache: healthState.getHealthCache,
        refreshHealthSnapshot: healthState.refreshGatewayHealthSnapshot,
        logHealth: { error: vi.fn() },
      } as unknown as GatewayRequestContext,
    });
    await flush();
    return { lastRun, probes, respond, call };
  }

  it("answers from the last run at once, inside the job's period, while the connect's probes are still running", async () => {
    const { lastRun, probes, respond, call } = await connectThenHealth(120_000);

    expect(respond).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenCalledWith(true, lastRun, undefined, { cached: true });
    await call;
    // Its background refresh joined the connect's rather than starting another.
    expect(getHealthSnapshotMock).toHaveBeenCalledTimes(2);

    probes.resolve(snapshotAt(NOW + 120_000));
    await flush();
  });

  it("waits for the connect's probes once the last run is a full period old", async () => {
    const { probes, respond, call } = await connectThenHealth(HEALTH_REFRESH_INTERVAL_MS);

    expect(respond).not.toHaveBeenCalled();

    const probed = snapshotAt(NOW + HEALTH_REFRESH_INTERVAL_MS);
    probes.resolve(probed);
    await call;
    expect(respond).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenCalledWith(true, probed, undefined);
  });
});
