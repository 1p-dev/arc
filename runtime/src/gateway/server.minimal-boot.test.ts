/**
 * The minimal test gateway, pinned at the wiring rather than at the predicate.
 *
 * `canon/test-gateway-mode.test.ts` proves the decision; this file proves that
 * `gateway/server.impl.ts` asks it and acts on the answer, by booting the real
 * gateway through the harness every other suite here uses and changing exactly
 * one thing between the boots.
 *
 * Which case is which, against the unfixed code (`process.env.VITEST === "1"`,
 * with vitest writing "true"):
 *
 *   - "boots minimally" FAILS -- the opted-in boot started the resource
 *     monitor, because the gate could never be true in-process. That is the red
 *     this file exists to have shown.
 *   - the "boots fully" cases PASS on the monitor assertion before and after.
 *     They are the control: without them "the monitor did not start" is
 *     satisfied by any boot that got far enough to do nothing, and the
 *     assertion would be worth nothing.
 *   - every case FAILS on its pricing-refresh assertion, which is the second
 *     dead gate: `!minimalTestGateway && process.env.VITEST !== "1"` meant "not
 *     under the test runner" and read the marker the same wrong way, so a real
 *     `fetch` and a self-rescheduling timer started in every gateway suite.
 *
 * Both cases set the opt-in themselves rather than inheriting it, so the file
 * pins the same mechanism in the ordinary `test:gateway` lane and in
 * `test:gateway:full-boot`, which forces the opt-in off for every other suite.
 * That lane's OWN mechanism -- the harness leaving an ambient off standing --
 * needs a hook registered before the harness's, so it lives next door in
 * `server.full-boot-lane.test.ts`.
 *
 * Both boots also ask `maintenance.tasks.list` over the socket (Admin >
 * Background Tasks, #69). `server.impl.ts` puts the maintenance scheduler's
 * `tasks` on the request context only when the full boot started one, and
 * every other test of those methods builds the context by hand, so this is the
 * one place that proves the wiring: the full boot must answer with the
 * gateway's own jobs, and the minimal boot, which runs no maintenance, with
 * "not available". Without the first, the line could be dropped, or the
 * scheduler started after the context is built, and the page would say "not
 * available" on every real gateway while every test stayed green.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scaleTestTimeout } from "../../test/helpers/timeout-scale.js";
import { MINIMAL_TEST_GATEWAY_ENV } from "../canon/test-gateway-mode.js";
import { captureEnv } from "../test-utils/env.js";
import {
  MAINTENANCE_TASKS_LIST_METHOD,
  MAINTENANCE_TASKS_UNAVAILABLE_REASON,
  type MaintenanceTasksList,
} from "./maintenance-tasks.js";
import { installGatewayTestHooks, rpcReq, startConnectedServerWithClient } from "./test-helpers.js";

type Started = Awaited<ReturnType<typeof startConnectedServerWithClient>>;

async function closeStarted(started: Started, reason: string): Promise<void> {
  started.ws.close();
  try {
    await started.server.close({ reason });
  } finally {
    started.envSnapshot.restore();
  }
}

const startResourceMonitor = vi.hoisted(() =>
  vi.fn(() => ({
    stop: () => {},
    updateConfig: () => {},
  })),
);

// importOriginal plus ONE override: a hand-listed factory would blank the rest
// of the module's surface, and the negative assertion below would then pass
// because the boot crashed rather than because it skipped the monitor.
vi.mock("../infra/resource-monitor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/resource-monitor.js")>()),
  startResourceMonitor,
}));

const startGatewayModelPricingRefresh = vi.hoisted(() => vi.fn(() => () => {}));

vi.mock("./model-pricing-cache.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-pricing-cache.js")>()),
  startGatewayModelPricingRefresh,
}));

installGatewayTestHooks();

let envSnapshot: ReturnType<typeof captureEnv> | undefined;

beforeEach(() => {
  envSnapshot = captureEnv([MINIMAL_TEST_GATEWAY_ENV]);
  startResourceMonitor.mockClear();
  startGatewayModelPricingRefresh.mockClear();
});

afterEach(() => {
  envSnapshot?.restore();
  envSnapshot = undefined;
});

describe("the minimal test gateway", () => {
  it(
    "boots minimally when a suite opts in under vitest's own marker",
    { timeout: scaleTestTimeout(120_000) },
    async () => {
      expect(process.env.VITEST).toBe("true");
      process.env[MINIMAL_TEST_GATEWAY_ENV] = "1";

      const started = await startConnectedServerWithClient();
      try {
        expect(startResourceMonitor).not.toHaveBeenCalled();
        expect(startGatewayModelPricingRefresh).not.toHaveBeenCalled();

        // No scheduler, so no tasks on the context: the methods say so.
        const tasks = await rpcReq(started.ws, MAINTENANCE_TASKS_LIST_METHOD, {});
        expect(tasks.ok).toBe(false);
        expect(tasks.error).toMatchObject({
          code: "UNAVAILABLE",
          details: { reason: MAINTENANCE_TASKS_UNAVAILABLE_REASON },
        });
      } finally {
        await closeStarted(started, "minimal boot pin");
      }
    },
  );

  it(
    "boots fully when nothing opted in (the control, on the same fixture)",
    { timeout: scaleTestTimeout(300_000) },
    async () => {
      delete process.env[MINIMAL_TEST_GATEWAY_ENV];

      const started = await startConnectedServerWithClient();
      try {
        expect(startResourceMonitor).toHaveBeenCalledTimes(1);
        // Full boot, still no network: the refresh is off under the test
        // runner whether or not the suite asked for the minimal gateway.
        expect(startGatewayModelPricingRefresh).not.toHaveBeenCalled();

        // The scheduler this boot started answers for itself over the socket.
        // Other subsystems register jobs of their own, so the gateway's own
        // are a subset; media cleanup runs only with a media keep time set.
        const tasks = await rpcReq<MaintenanceTasksList>(started.ws, MAINTENANCE_TASKS_LIST_METHOD, {});
        expect(tasks.ok).toBe(true);
        const listed = tasks.payload?.tasks ?? [];
        expect(listed.map((task) => task.name)).toEqual(
          expect.arrayContaining([
            "gateway-health-refresh",
            "gateway-dedupe-sweep",
            "routing-store-maintenance",
            "managed-temp-sweep",
            "vault-material-sweep",
            "usage-retention-prune",
            "chat-index-orphan-sweep",
          ]),
        );
        expect(listed.find((task) => task.name === "gateway-health-refresh")).toMatchObject({
          label: "Channel health check",
          pausable: false,
        });
        expect(tasks.payload?.summary.tasks).toBe(listed.length);
      } finally {
        await closeStarted(started, "full boot control");
      }
    },
  );
});
