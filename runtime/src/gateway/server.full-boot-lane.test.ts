/**
 * The `test:gateway:full-boot` lane's mechanism, end to end.
 *
 * That lane (CI: `runtime-gateway-full-boot`) sets `PLAYER_ONE_TEST_MINIMAL_GATEWAY=0`
 * on the process and expects all 300-odd gateway suites to boot the real
 * gateway. The only thing standing between it and a silently minimal run is
 * that `installGatewayTestHooks` opts in through `requestMinimalTestGateway`,
 * which leaves an explicit off alone, rather than assigning "1" -- and it opts
 * in before EVERY test, so an assignment would win.
 *
 * A regression there breaks nothing loudly: the lane would go green having
 * measured the minimal boot it exists to avoid. So this file reproduces the
 * lane's shape rather than trusting it. The `beforeEach` below is registered
 * BEFORE the harness's, so vitest runs it first and the harness sees the off
 * exactly as the lane's launcher leaves it. That ordering is the whole point of
 * a separate file: a hook added inside `server.minimal-boot.test.ts` would run
 * after the harness had already decided.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { scaleTestTimeout } from "../../test/helpers/timeout-scale.js";
import { isMinimalTestGateway, MINIMAL_TEST_GATEWAY_ENV } from "../canon/test-gateway-mode.js";
import { getFreePort, installGatewayTestHooks, startGatewayServer } from "./test-helpers.js";

const startResourceMonitor = vi.hoisted(() =>
  vi.fn(() => ({
    stop: () => {},
    updateConfig: () => {},
  })),
);

vi.mock("../infra/resource-monitor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/resource-monitor.js")>()),
  startResourceMonitor,
}));

// Registered first, so it stands in for the lane's launcher.
beforeEach(() => {
  process.env[MINIMAL_TEST_GATEWAY_ENV] = "0";
  startResourceMonitor.mockClear();
});

installGatewayTestHooks();

describe("PLAYER_ONE_TEST_MINIMAL_GATEWAY=0 over the whole lane", () => {
  it("survives the harness opting every suite in", () => {
    // The harness's beforeEach has already run by now and called
    // requestMinimalTestGateway(). An assignment there would read "1" here.
    expect(process.env[MINIMAL_TEST_GATEWAY_ENV]).toBe("0");
    expect(isMinimalTestGateway()).toBe(false);
  });

  it("boots the real gateway", { timeout: scaleTestTimeout(300_000) }, async () => {
    const server = await startGatewayServer(await getFreePort());
    try {
      expect(startResourceMonitor).toHaveBeenCalledTimes(1);
    } finally {
      await server.close({ reason: "full-boot lane pin" });
    }
  });
});
