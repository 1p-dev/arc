import { afterEach, describe, expect, it, vi } from "vitest";
import { resetGatewayThreadPoolRecordForTests, sizeGatewayThreadPool } from "../bootstrap/gateway-thread-pool.js";
import { logGatewayStartup } from "./server-startup-log.js";

describe("gateway startup log", () => {
  afterEach(() => {
    resetGatewayThreadPoolRecordForTests();
  });

  it("reports the file thread pool the entry sized, through the gateway's logger only", async () => {
    await sizeGatewayThreadPool({ command: "gateway", env: {}, startPool: async () => {} });
    const info = vi.fn();
    const warn = vi.fn();
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});

    logGatewayStartup({ cfg: {}, bindHost: "127.0.0.1", port: 18789, log: { info, warn }, isNixMode: false });

    // At info when the running count matches, as a warning when it does not
    // (this test process's own pool was not sized), "unknown" without /proc.
    const lines = [...info.mock.calls, ...warn.mock.calls].map((c) => String(c[0]));
    expect(lines.filter((l) => l.startsWith("file thread pool:"))).toHaveLength(1);
    expect(consoleLog).not.toHaveBeenCalled();
    consoleLog.mockRestore();
  });

  it("says nothing about the pool when the entry left it alone", () => {
    const info = vi.fn();
    const warn = vi.fn();
    logGatewayStartup({ cfg: {}, bindHost: "127.0.0.1", port: 18789, log: { info, warn }, isNixMode: false });
    const lines = [...info.mock.calls, ...warn.mock.calls].map((c) => String(c[0]));
    expect(lines.some((l) => l.startsWith("file thread pool:"))).toBe(false);
  });

  it("names no model, and does not throw, on a boot with no provider connected", () => {
    const info = vi.fn();
    const warn = vi.fn();

    // An empty config under test: nothing routes and nothing is connected, so
    // there is no model to name, and no model written in code stands in.
    expect(() =>
      logGatewayStartup({
        cfg: {},
        bindHost: "127.0.0.1",
        port: 18789,
        log: { info, warn },
        isNixMode: false,
      }),
    ).not.toThrow();

    expect(info).toHaveBeenCalledWith("agent model: none (no provider connected)", expect.anything());
  });

  it("warns when dangerous config flags are enabled", () => {
    const info = vi.fn();
    const warn = vi.fn();

    logGatewayStartup({
      cfg: {
        gateway: {
          controlUi: {
            dangerouslyDisableDeviceAuth: true,
          },
        },
      },
      bindHost: "127.0.0.1",
      port: 18789,
      log: { info, warn },
      isNixMode: false,
    });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("dangerous config flags enabled"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("gateway.controlUi.dangerouslyDisableDeviceAuth=true"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("1p security audit"));
  });

  it("does not warn when dangerous config flags are disabled", () => {
    const info = vi.fn();
    const warn = vi.fn();

    logGatewayStartup({
      cfg: {},
      bindHost: "127.0.0.1",
      port: 18789,
      log: { info, warn },
      isNixMode: false,
    });

    expect(warn).not.toHaveBeenCalled();
  });

  it("does not name the Control UI platform defaults at boot", () => {
    const info = vi.fn();
    const warn = vi.fn();

    // The operator's ruling of 2026-09-08 made both of these the platform
    // default, so neither an unset config nor an explicit true is a warning.
    for (const controlUi of [
      undefined,
      { allowInsecureAuth: true, dangerouslyAllowHostHeaderOriginFallback: true },
      { allowInsecureAuth: false, dangerouslyAllowHostHeaderOriginFallback: false },
    ]) {
      logGatewayStartup({
        cfg: { gateway: { controlUi } },
        bindHost: "127.0.0.1",
        port: 18789,
        log: { info, warn },
        isNixMode: false,
      });
    }

    expect(warn).not.toHaveBeenCalled();
  });

  it("still names the other dangerous flags beside the Control UI defaults", () => {
    const info = vi.fn();
    const warn = vi.fn();

    logGatewayStartup({
      cfg: {
        gateway: {
          controlUi: {
            allowInsecureAuth: true,
            dangerouslyAllowHostHeaderOriginFallback: true,
            dangerouslyDisableDeviceAuth: true,
          },
        },
      },
      bindHost: "127.0.0.1",
      port: 18789,
      log: { info, warn },
      isNixMode: false,
    });

    expect(warn).toHaveBeenCalledTimes(1);
    const warning = warn.mock.calls[0]?.[0] as string;
    expect(warning).toContain("gateway.controlUi.dangerouslyDisableDeviceAuth=true");
    expect(warning).not.toContain("gateway.controlUi.allowInsecureAuth");
    expect(warning).not.toContain("gateway.controlUi.dangerouslyAllowHostHeaderOriginFallback");
  });

  it("logs all listen endpoints on a single line", () => {
    const info = vi.fn();
    const warn = vi.fn();

    logGatewayStartup({
      cfg: {},
      bindHost: "127.0.0.1",
      bindHosts: ["127.0.0.1", "::1"],
      port: 18789,
      log: { info, warn },
      isNixMode: false,
    });

    const listenMessages = info.mock.calls
      .map((call) => call[0])
      .filter((message) => message.startsWith("listening on "));
    expect(listenMessages).toEqual([`listening on ws://127.0.0.1:18789, ws://[::1]:18789 (PID ${process.pid})`]);
  });
});
