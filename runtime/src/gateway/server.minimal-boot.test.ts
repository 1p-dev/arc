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
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scaleTestTimeout } from "../../test/helpers/timeout-scale.js";
import { MINIMAL_TEST_GATEWAY_ENV } from "../canon/test-gateway-mode.js";
import { captureEnv, playerOneEnvNamesToClear } from "../test-utils/env.js";
import { getFreePort, installGatewayTestHooks, startGatewayServer } from "./test-helpers.js";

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

// The harness captures the Easy spelling; the OpenClaw twin is the fallback
// `readPlayerOneEnv` consults, so a case that clears the fact has to clear both.
let envSnapshot: ReturnType<typeof captureEnv> | undefined;

beforeEach(() => {
  envSnapshot = captureEnv(playerOneEnvNamesToClear(MINIMAL_TEST_GATEWAY_ENV));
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

      const server = await startGatewayServer(await getFreePort());
      try {
        expect(startResourceMonitor).not.toHaveBeenCalled();
        expect(startGatewayModelPricingRefresh).not.toHaveBeenCalled();
      } finally {
        await server.close({ reason: "minimal boot pin" });
      }
    },
  );

  it(
    "boots fully when nothing opted in (the control, on the same fixture)",
    { timeout: scaleTestTimeout(300_000) },
    async () => {
      for (const name of playerOneEnvNamesToClear(MINIMAL_TEST_GATEWAY_ENV)) {
        delete process.env[name];
      }

      const server = await startGatewayServer(await getFreePort());
      try {
        expect(startResourceMonitor).toHaveBeenCalledTimes(1);
        // Full boot, still no network: the refresh is off under the test
        // runner whether or not the suite asked for the minimal gateway.
        expect(startGatewayModelPricingRefresh).not.toHaveBeenCalled();
      } finally {
        await server.close({ reason: "full boot control" });
      }
    },
  );
});
