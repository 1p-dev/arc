import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const { callGatewayMock, configState } = vi.hoisted(() => ({
  callGatewayMock: vi.fn(),
  configState: { value: {} as Record<string, unknown> },
}));
let callGatewayTool: (typeof import("./gateway.js"))["callGatewayTool"];
let resolveGatewayOptions: (typeof import("./gateway.js"))["resolveGatewayOptions"];

vi.mock("../../config/config.js", () => ({
  loadConfig: () => configState.value,
  resolveGatewayPort: () => 18789,
}));
vi.mock("../../gateway/call.js", () => ({
  callGateway: (...args: unknown[]) => callGatewayMock(...args),
}));

describe("gateway tool defaults", () => {
  const envSnapshot = {
    gatewayToken: process.env.PLAYER_ONE_GATEWAY_TOKEN,
  };

  beforeEach(async () => {
    vi.resetModules();
    callGatewayMock.mockReset();
    configState.value = {};
    delete process.env.PLAYER_ONE_GATEWAY_TOKEN;
    ({ callGatewayTool, resolveGatewayOptions } = await import("./gateway.js"));
  });

  afterAll(() => {
    if (envSnapshot.gatewayToken === undefined) {
      delete process.env.PLAYER_ONE_GATEWAY_TOKEN;
    } else {
      process.env.PLAYER_ONE_GATEWAY_TOKEN = envSnapshot.gatewayToken;
    }
  });

  it("leaves url undefined so callGateway can use config", () => {
    const opts = resolveGatewayOptions();
    expect(opts.url).toBeUndefined();
  });

  it("accepts allowlisted gatewayUrl overrides (SSRF hardening)", async () => {
    callGatewayMock.mockResolvedValueOnce({ ok: true });
    await callGatewayTool("health", { gatewayUrl: "ws://127.0.0.1:18789", gatewayToken: "t", timeoutMs: 5000 }, {});
    expect(callGatewayMock).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "ws://127.0.0.1:18789",
        token: "t",
        timeoutMs: 5000,
        scopes: ["operator.read"],
      }),
    );
  });

  it("uses PLAYER_ONE_GATEWAY_TOKEN for allowlisted local overrides", () => {
    process.env.PLAYER_ONE_GATEWAY_TOKEN = "env-token";
    const opts = resolveGatewayOptions({ gatewayUrl: "ws://127.0.0.1:18789" });
    expect(opts.url).toBe("ws://127.0.0.1:18789");
    expect(opts.token).toBe("env-token");
  });

  it("falls back to config gateway.auth.token when env is unset for local overrides", () => {
    configState.value = {
      gateway: {
        auth: { token: "config-token" },
      },
    };
    const opts = resolveGatewayOptions({ gatewayUrl: "ws://127.0.0.1:18789" });
    expect(opts.token).toBe("config-token");
  });

  it("uses gateway.remote.token for allowlisted remote overrides", () => {
    configState.value = {
      gateway: {
        remote: {
          url: "wss://gateway.example",
          token: "remote-token",
        },
      },
    };
    const opts = resolveGatewayOptions({ gatewayUrl: "wss://gateway.example" });
    expect(opts.url).toBe("wss://gateway.example");
    expect(opts.token).toBe("remote-token");
  });

  it("does not leak local env/config tokens to remote overrides", () => {
    process.env.PLAYER_ONE_GATEWAY_TOKEN = "local-env-token";
    configState.value = {
      gateway: {
        auth: { token: "local-config-token" },
        remote: {
          url: "wss://gateway.example",
        },
      },
    };
    const opts = resolveGatewayOptions({ gatewayUrl: "wss://gateway.example" });
    expect(opts.token).toBeUndefined();
  });

  it("ignores unresolved local token SecretRef for strict remote overrides", () => {
    configState.value = {
      gateway: {
        auth: {
          mode: "token",
          token: { source: "env", provider: "default", id: "MISSING_LOCAL_TOKEN" },
        },
        remote: {
          url: "wss://gateway.example",
        },
      },
      secrets: {
        providers: {
          default: { source: "env" },
        },
      },
    };
    const opts = resolveGatewayOptions({ gatewayUrl: "wss://gateway.example" });
    expect(opts.token).toBeUndefined();
  });

  it("explicit gatewayToken overrides fallback token resolution", () => {
    process.env.PLAYER_ONE_GATEWAY_TOKEN = "local-env-token";
    configState.value = {
      gateway: {
        remote: {
          url: "wss://gateway.example",
          token: "remote-token",
        },
      },
    };
    const opts = resolveGatewayOptions({
      gatewayUrl: "wss://gateway.example",
      gatewayToken: "explicit-token",
    });
    expect(opts.token).toBe("explicit-token");
  });

  it("uses least-privilege write scope for write methods", async () => {
    callGatewayMock.mockResolvedValueOnce({ ok: true });
    await callGatewayTool("wake", {}, { mode: "now", text: "hi" });
    expect(callGatewayMock).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "wake",
        scopes: ["operator.write"],
      }),
    );
  });

  it("uses least-privilege write scope for webhook.create", async () => {
    callGatewayMock.mockResolvedValueOnce({ ok: true });
    await callGatewayTool("webhook.create", {}, { kind: "notify", target: {} });
    expect(callGatewayMock).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "webhook.create",
        scopes: ["operator.write"],
      }),
    );
  });

  it("uses admin scope only for admin methods", async () => {
    callGatewayMock.mockResolvedValueOnce({ ok: true });
    await callGatewayTool("cron.add", {}, { id: "job-1" });
    expect(callGatewayMock).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "cron.add",
        scopes: ["operator.admin"],
      }),
    );
  });

  it("default-denies unknown methods by sending no scopes", async () => {
    callGatewayMock.mockResolvedValueOnce({ ok: true });
    await callGatewayTool("nonexistent.method", {}, {});
    expect(callGatewayMock).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "nonexistent.method",
        scopes: [],
      }),
    );
  });

  it("rejects non-allowlisted overrides (SSRF hardening)", async () => {
    await expect(
      callGatewayTool("health", { gatewayUrl: "ws://127.0.0.1:8080", gatewayToken: "t" }, {}),
    ).rejects.toThrow(/gatewayUrl override rejected/i);
    await expect(
      callGatewayTool("health", { gatewayUrl: "ws://169.254.169.254", gatewayToken: "t" }, {}),
    ).rejects.toThrow(/gatewayUrl override rejected/i);
  });

  it("gives node.invoke a 5s gateway margin so the computer's own timeout fires first", async () => {
    callGatewayMock.mockResolvedValue({ ok: true });
    await callGatewayTool(
      "node.invoke",
      { timeoutMs: 10_000 },
      { nodeId: "n1", command: "shell.run", timeoutMs: 10_000 },
    );
    expect(callGatewayMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ method: "node.invoke", timeoutMs: 15_000 }),
    );

    await callGatewayTool("node.invoke", {}, { nodeId: "n1", command: "system.notify" });
    expect(callGatewayMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ method: "node.invoke", timeoutMs: 35_000 }),
    );

    await callGatewayTool(
      "node.invoke",
      { timeoutMs: 125_000 },
      { nodeId: "n1", command: "photos.latest", timeoutMs: 120_000 },
    );
    expect(callGatewayMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ method: "node.invoke", timeoutMs: 125_000 }),
    );
  });
});
