import { afterEach, describe, expect, it } from "vitest";
import { GatewayLockError } from "../infra/gateway-lock.js";
import { isGatewayProcess } from "../infra/gateway-process-context.js";
import { createPluginRuntime } from "../plugins/runtime/index.js";
import {
  getFreePort,
  installGatewayTestHooks,
  occupyPort,
  startGatewayServer,
} from "./test-helpers.js";

installGatewayTestHooks();

const ownershipKey = Symbol.for("openclaw.gatewayProcessOwnership");
const ownershipStore = globalThis as Record<PropertyKey, unknown>;

afterEach(() => {
  delete ownershipStore[ownershipKey];
});

describe("gateway process ownership lifecycle", () => {
  it("owns the process before plugin runtime construction and releases it on close", async () => {
    expect(isGatewayProcess()).toBe(false);
    const server = await startGatewayServer(await getFreePort());
    try {
      expect(isGatewayProcess()).toBe(true);
      const runtime = createPluginRuntime();
      expect(runtime.process.isGateway).toBe(true);
    } finally {
      await server.close({ reason: "process context test complete" });
    }
    expect(isGatewayProcess()).toBe(false);
  });

  it("retains ownership when failed startup cannot prove complete teardown", async () => {
    const { server: blocker, port } = await occupyPort();
    try {
      const startup = startGatewayServer(port);
      await expect(startup).rejects.toBeInstanceOf(GatewayLockError);
      await expect(startup).rejects.toThrow(/already listening/i);
      expect(isGatewayProcess()).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) => {
        blocker.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});
