import { beforeEach, describe, expect, it, vi } from "vitest";

type GatewayClientOptions = {
  onHelloOk?: (hello: Record<string, unknown>) => void;
  onConnectError?: (error: Error) => void;
  [key: string]: unknown;
};

const gatewayMock = vi.hoisted(() => ({
  instances: [] as Array<{
    options: GatewayClientOptions;
    request: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
  }>,
}));

vi.mock("openclaw/plugin-sdk/gateway-runtime", () => ({
  GatewayClient: class {
    readonly request = vi.fn(async () => ({ ok: true }));
    readonly start: ReturnType<typeof vi.fn>;
    readonly stop = vi.fn();

    constructor(readonly options: GatewayClientOptions) {
      this.start = vi.fn(() => options.onHelloOk?.({}));
      gatewayMock.instances.push(this);
    }
  },
}));

import { connectGatewayClient } from "../../plugin/src/subagentRuntimeFallback.js";

describe("loopback gateway fallback", () => {
  beforeEach(() => {
    gatewayMock.instances.length = 0;
  });

  it("delegates authentication and requests to the canonical GatewayClient", async () => {
    const client = await connectGatewayClient({
      url: "ws://127.0.0.1:18789",
      token: "test-token", // pragma: allowlist secret
      requestTimeoutMs: 1_000,
    });

    expect(gatewayMock.instances).toHaveLength(1);
    const gateway = gatewayMock.instances[0];
    expect(gateway.options).toMatchObject({
      url: "ws://127.0.0.1:18789",
      token: "test-token",
      clientName: "gateway-client",
      clientDisplayName: "Easy Internal Network",
      mode: "backend",
      role: "operator",
    });
    expect(gateway.options).not.toHaveProperty("platform");
    expect(gateway.options).not.toHaveProperty("deviceIdentity");
    expect(gateway.start).toHaveBeenCalledOnce();

    await expect(client.request("health", {})).resolves.toEqual({ ok: true });
    expect(gateway.request).toHaveBeenCalledWith("health", {}, {});

    client.close();
    expect(gateway.stop).toHaveBeenCalledOnce();
  });
});
