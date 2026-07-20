import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearGatewayConnectionRuntime,
  getGatewayConnectionRuntime,
  initializeGatewayConnectionService,
} from "./runtime.js";
import type { ConnectionService } from "./service.js";
import type { ConnectionRuntime } from "./types.js";

function runtime(): ConnectionRuntime {
  return {
    requirements: vi.fn(async () => ({})),
    start: vi.fn(async () => ({})),
    status: vi.fn(async () => ({})),
    disconnect: vi.fn(async () => ({})),
  };
}

function service(connectionRuntime: ConnectionRuntime): ConnectionService {
  return {
    runtime: connectionRuntime,
    hasAdapter: vi.fn(() => true),
    oauthCallback: vi.fn(async () => ({ statusCode: 200, html: "ok" })),
  };
}

describe("gateway connection runtime", () => {
  afterEach(() => {
    clearGatewayConnectionRuntime();
  });

  it("binds the runtime owned by the successfully initialised gateway service", () => {
    const expected = runtime();
    const createService = vi.fn(() => service(expected));

    const created = initializeGatewayConnectionService({
      dependencies: { deliver: vi.fn() as never },
      createService,
    });

    expect(created?.runtime).toBe(expected);
    expect(getGatewayConnectionRuntime()).toBe(expected);
    expect(createService).toHaveBeenCalledTimes(1);
  });

  it("disables connections once without retrying or failing gateway boot", () => {
    const warn = vi.fn();
    const createService = vi.fn(() => {
      throw new Error("database unavailable");
    });

    const created = initializeGatewayConnectionService({
      dependencies: { deliver: vi.fn() as never },
      logger: { warn },
      createService,
    });

    expect(created).toBeNull();
    expect(getGatewayConnectionRuntime()).toBeUndefined();
    expect(createService).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("does not let a logger failure escape the fail-open boundary", () => {
    expect(() =>
      initializeGatewayConnectionService({
        dependencies: { deliver: vi.fn() as never },
        logger: {
          warn() {
            throw new Error("logger unavailable");
          },
        },
        createService() {
          throw new Error("database unavailable");
        },
      }),
    ).not.toThrow();
    expect(getGatewayConnectionRuntime()).toBeUndefined();
  });
});
