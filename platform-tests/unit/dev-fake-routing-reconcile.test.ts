import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `dev-fake/routing.ts` (runtime-owned since chunk 11) had no coverage. It is the one boot step of
 * this fixture that talks to the router, and it runs on EVERY boot -- including
 * with the flag off, where its job is to remove the fake routes. Two properties
 * matter and neither was held:
 *
 *  - it writes only when the table actually changes, so it is not a second
 *    every-boot writer beside the config reconcile (which was one, until
 *    `b720494af`);
 *  - it never throws into boot. The router RPC is not up when the plugin boots,
 *    so the retry loop is the normal path, and its exhaustion has to warn and
 *    return rather than take the runtime down with it.
 */

const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
let table: Record<string, unknown> = {};
let failuresRemaining = 0;
let attempts = 0;

/**
 * The reconcile moved to the runtime in chunk 11 and imports the loopback
 * client DIRECTLY, so mocking `player-one/plugin-sdk/player-one-gateway` would be INERT --
 * and not silently: every case would spend its six retries against a real
 * connection before failing. Enumerated rather than spread over
 * `importOriginal`, because the real client's graph reaches the session tools
 * and fails at import in a unit suite.
 */
vi.mock("../../runtime/src/gateway/loopback/client.js", () => ({
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string, params: Record<string, unknown>) => {
        if (method === "routing.get") attempts += 1;
        if (failuresRemaining > 0) {
          failuresRemaining -= 1;
          throw new Error("routing rpc not ready");
        }
        requests.push({ method, params });
        if (method === "routing.get") return { table };
        return {};
      },
    }),
}));

const { reconcileDevFakeRouting } = await import(
  "../../runtime/src/dev-fake/routing.js"
);
const { applyDevFakeRoutingMutations } = await import(
  "../../runtime/src/dev-fake/routing-table.js"
);

function makeLogger() {
  const lines: string[] = [];
  return { lines, info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m) };
}

beforeEach(() => {
  requests.length = 0;
  table = {};
  failuresRemaining = 0;
  attempts = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("reconcileDevFakeRouting", () => {
  it("writes the pinned routes on an empty table and says so", async () => {
    const logger = makeLogger();
    await reconcileDevFakeRouting(true, logger);
    expect(requests.map((r) => r.method)).toEqual(["routing.get", "routing.set"]);
    expect(logger.lines.join("\n")).toContain("pinned fake agents in the model router");
  });

  it("is idempotent: a table that already carries the routes is not written again", async () => {
    // The property that keeps this off the every-boot-writer list.
    table = applyDevFakeRoutingMutations({}, true).table as Record<string, unknown>;
    const logger = makeLogger();
    await reconcileDevFakeRouting(true, logger);
    expect(requests.map((r) => r.method)).toEqual(["routing.get"]);
    expect(logger.lines).toEqual([]);
  });

  it("removes the routes with the flag off, then converges", async () => {
    table = applyDevFakeRoutingMutations({}, true).table as Record<string, unknown>;
    const first = makeLogger();
    await reconcileDevFakeRouting(false, first);
    expect(requests.map((r) => r.method)).toEqual(["routing.get", "routing.set"]);
    expect(first.lines.join("\n")).toContain("removed fake-agent model routes");

    table = requests[1]!.params.table as Record<string, unknown>;
    requests.length = 0;
    const second = makeLogger();
    await reconcileDevFakeRouting(false, second);
    expect(requests.map((r) => r.method)).toEqual(["routing.get"]);
    expect(second.lines).toEqual([]);
  });

  it("writes nothing at all when the flag is off and there is nothing to remove", async () => {
    const logger = makeLogger();
    await reconcileDevFakeRouting(false, logger);
    expect(requests.map((r) => r.method)).toEqual(["routing.get"]);
    expect(logger.lines).toEqual([]);
  });

  it("retries a not-yet-ready router and succeeds on a later attempt", async () => {
    // The normal path: the plugin boots before the router RPC answers.
    vi.useFakeTimers();
    failuresRemaining = 2;
    const logger = makeLogger();
    const done = reconcileDevFakeRouting(true, logger);
    await vi.advanceTimersByTimeAsync(3_000);
    await done;
    expect(requests.map((r) => r.method)).toEqual(["routing.get", "routing.set"]);
    expect(logger.lines.join("\n")).toContain("pinned fake agents in the model router");
  });

  it("stops between attempts once the gateway's close aborts it, and writes nothing", async () => {
    // A boot job (gateway/boot-jobs.ts): still retrying when its gateway
    // closed, it used to go on for five more seconds against whichever gateway
    // listened next.
    vi.useFakeTimers();
    failuresRemaining = Number.POSITIVE_INFINITY;
    const controller = new AbortController();
    const logger = makeLogger();
    const done = reconcileDevFakeRouting(true, logger, controller.signal).then(
      () => "returned",
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(1_500);
    expect(attempts).toBe(2);

    controller.abort();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(await done).toMatchObject({ message: "aborted" });
    expect(attempts).toBe(2);
    expect(requests).toEqual([]);
    expect(logger.lines).toEqual([]);
  });

  it("gives up after six attempts with a warning, and never throws into boot", async () => {
    vi.useFakeTimers();
    failuresRemaining = Number.POSITIVE_INFINITY;
    const logger = makeLogger();
    const done = reconcileDevFakeRouting(true, logger);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(done).resolves.toBeUndefined();
    expect(requests).toEqual([]);
    expect(logger.lines.join("\n")).toContain("model-route reconcile failed after 6 attempts");
    expect(logger.lines.join("\n")).toContain("routing rpc not ready");
  });
});
