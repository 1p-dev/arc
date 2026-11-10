import { describe, expect, it } from "vitest";
import { __testing as sessionRunStop, cancelGatewaySessionWakes } from "./session-run-stop.js";
import { getFreePort, installGatewayTestHooks, startGatewayServer } from "./test-helpers.js";

installGatewayTestHooks();

// A manager stopping a session below it goes through the stop the gateway
// registers when it starts (session-run-stop.ts). Unregistered, the stop does
// nothing and the old behaviour comes back unseen: the stopped run written up
// as "LLM request failed" and its chat reading as running (arc lane E review,
// 2026-11-10: removing the registration left every other test green).
describe("the gateway's stop for a session's runs", () => {
  it("is registered while the gateway runs and released when it closes", async () => {
    expect(sessionRunStop.isRegistered()).toBe(false);
    const server = await startGatewayServer(await getFreePort());
    try {
      expect(sessionRunStop.isRegistered()).toBe(true);
      // The halt's wake removal reads the gateway's own scheduler (arc lane F).
      await expect(cancelGatewaySessionWakes("agent:main:subagent:nothing-scheduled")).resolves.toEqual([]);
    } finally {
      await server.close({ reason: "session run stop test complete" });
    }
    expect(sessionRunStop.isRegistered()).toBe(false);
  });
});
