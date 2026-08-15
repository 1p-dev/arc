import { describe, expect, it, vi } from "vitest";
import { createGatewayCloseHandler } from "./server-close.js";

vi.mock("../channels/plugins/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../channels/plugins/index.js")>()),
  listChannelPlugins: () => [],
}));

vi.mock("../hooks/gmail-watcher.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../hooks/gmail-watcher.js")>()),
  stopGmailWatcher: vi.fn(async () => undefined),
}));

describe("createGatewayCloseHandler", () => {
  it("stops callback producers before consumers and unsubscribes lifecycle listeners", async () => {
    const cronStop = vi.fn();
    const sessionInputStop = vi.fn();
    const lifecycleUnsub = vi.fn();
    const close = createGatewayCloseHandler({
      bonjourStop: null,
      tailscaleCleanup: null,
      canvasHost: null,
      canvasHostServer: null,
      stopChannel: vi.fn(async () => undefined),
      pluginServices: null,
      cron: { stop: cronStop },
      sentryRunner: { stop: vi.fn() } as never,
      resourceMonitor: { stop: vi.fn(), updateConfig: vi.fn() },
      resourceGovernor: { stop: vi.fn(), updateConfig: vi.fn() },
      noteCleanShutdown: vi.fn(),
      resourcePressureUnsub: null,
      resourceDiskUnsub: null,
      governorNoticesUnsub: null,
      governorPostureUnsub: null,
      updateCheckStop: null,
      sessionInputStop,
      nodePresenceTimers: new Map(),
      broadcast: vi.fn(),
      tickInterval: setInterval(() => undefined, 60_000),
      healthInterval: setInterval(() => undefined, 60_000),
      dedupeCleanup: setInterval(() => undefined, 60_000),
      mediaCleanup: null,
      tempCleanup: setInterval(() => undefined, 60_000),
      agentUnsub: null,
      heartbeatUnsub: null,
      transcriptUnsub: null,
      lifecycleUnsub,
      chatRunState: { clear: vi.fn() },
      clients: new Set(),
      configReloader: { stop: vi.fn(async () => undefined) },
      browserControl: null,
      wss: { close: (cb: () => void) => cb() } as never,
      httpServer: {
        close: (cb: (err?: Error | null) => void) => cb(null),
        closeIdleConnections: vi.fn(),
      } as never,
    });

    await close({ reason: "test shutdown" });

    expect(cronStop).toHaveBeenCalledTimes(1);
    expect(sessionInputStop).toHaveBeenCalledTimes(1);
    expect(cronStop.mock.invocationCallOrder[0]).toBeLessThan(
      sessionInputStop.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(lifecycleUnsub).toHaveBeenCalledTimes(1);
  });
});
