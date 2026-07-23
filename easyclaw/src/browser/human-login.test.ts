import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import {
  __testing,
  finishBrowserLogin,
  getBrowserLoginStatus,
  handleBrowserLoginHttpRequest,
  handleBrowserLoginUpgrade,
  startBrowserLogin,
} from "./human-login.js";

const browserStart = vi.fn(async () => {});
const browserStop = vi.fn(async () => {});
const backendStop = vi.fn(async () => {});
const notifyHandBack = vi.fn(async () => {});
const startBackend = vi.fn(
  async (): Promise<{
    mode: "local" | "docker";
    noVncPort: number;
    noVncPassword?: string;
    stop: typeof backendStop;
  }> => ({
    mode: "local",
    noVncPort: 1,
    stop: backendStop,
  }),
);
const loadConfig = vi.fn(() => ({
  browser: {
    enabled: true,
    headless: true,
    profiles: {
      "client-one": { cdpPort: 18801, color: "#123456" },
    },
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  __testing.setDepsForTest({
    browserStart: browserStart as never,
    browserStop: browserStop as never,
    loadConfig: loadConfig as never,
    notifyHandBack: notifyHandBack as never,
    startBackend: startBackend as never,
  });
});

afterEach(async () => {
  await __testing.reset();
  __testing.setDepsForTest(null);
});

describe("human browser login", () => {
  it("waits for noVNC HTTP assets instead of accepting an open port", async () => {
    let attempts = 0;
    const upstream = createServer((_req, res) => {
      attempts += 1;
      if (attempts < 3) {
        res.statusCode = 503;
        res.end("starting");
        return;
      }
      res.end("ready");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;
    try {
      await expect(__testing.waitForNoVncHttp(upstreamPort, 2_000)).resolves.toBeUndefined();
      expect(attempts).toBe(3);
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("hands a managed profile to a person, then resumes automation", async () => {
    const info = await startBrowserLogin({
      profile: "client-one",
      startUrl: "https://accounts.example.test",
    });

    expect(browserStop).toHaveBeenCalledWith(undefined, { profile: "client-one" });
    expect(startBackend).toHaveBeenCalledWith(
      expect.objectContaining({
        profile: expect.objectContaining({ name: "client-one" }),
        startUrl: "https://accounts.example.test",
      }),
    );
    expect(info.path).toMatch(/^\/v1\/browser-login\/[A-Za-z0-9_-]+\/$/);
    expect(getBrowserLoginStatus("client-one")).toMatchObject({ active: true });

    await expect(
      finishBrowserLogin({ profile: "client-one", resumeAutomation: true }),
    ).resolves.toEqual({ ok: true, profile: "client-one", resumed: true });
    expect(backendStop).toHaveBeenCalledOnce();
    expect(browserStart).toHaveBeenCalledWith(undefined, { profile: "client-one" });
    expect(getBrowserLoginStatus("client-one")).toBeNull();
  });

  it("returns the same live handoff when start is repeated", async () => {
    const first = await startBrowserLogin({ profile: "client-one" });
    const second = await startBrowserLogin({ profile: "client-one" });

    expect(second.path).toBe(first.path);
    expect(startBackend).toHaveBeenCalledOnce();
  });

  it("returns browser control and wakes the originating agent", async () => {
    const info = await startBrowserLogin({
      profile: "client-one",
      agentSessionKey: "agent:main:aa:test-project",
    });
    const gateway = createServer((req, res) => {
      if (!handleBrowserLoginHttpRequest(req, res)) {
        res.statusCode = 404;
        res.end();
      }
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    const gatewayPort = (gateway.address() as AddressInfo).port;
    try {
      const response = await fetch(`http://127.0.0.1:${gatewayPort}${info.path}hand-back`, {
        method: "POST",
      });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        ok: true,
        profile: "client-one",
        resumed: true,
        notified: true,
      });
      expect(backendStop).toHaveBeenCalledOnce();
      expect(browserStart).toHaveBeenCalledWith(undefined, { profile: "client-one" });
      expect(notifyHandBack).toHaveBeenCalledWith({
        sessionKey: "agent:main:aa:test-project",
        profile: "client-one",
        idempotencyKey: expect.stringMatching(/^browser-handback:client-one:\d+$/),
      });
      expect(getBrowserLoginStatus("client-one")).toBeNull();
    } finally {
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
    }
  });

  it("proxies noVNC assets through the gateway path", async () => {
    const upstream = createServer((req, res) => {
      res.setHeader("Content-Type", "text/plain");
      res.end(`upstream:${req.url}`);
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;
    startBackend.mockResolvedValueOnce({
      mode: "docker",
      noVncPort: upstreamPort,
      noVncPassword: "a1B2c3D4",
      stop: backendStop,
    });
    const info = await startBrowserLogin({ profile: "client-one" });

    const gateway = createServer((req, res) => {
      if (!handleBrowserLoginHttpRequest(req, res)) {
        res.statusCode = 404;
        res.end();
      }
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    const gatewayPort = (gateway.address() as AddressInfo).port;
    try {
      const redirect = await fetch(`http://127.0.0.1:${gatewayPort}${info.path}`, {
        redirect: "manual",
      });
      expect(redirect.status).toBe(302);
      const location = redirect.headers.get("location") ?? "";
      expect(location).toContain("vnc.html?");
      expect(location).toContain("autoconnect=1");
      expect(location).toContain("reconnect=1");
      expect(location).toContain("resize=remote");
      expect(location).toContain("path=v1%2Fbrowser-login%2F");
      expect(location).toContain("#password=a1B2c3D4");
      expect(location.slice(0, location.indexOf("#"))).not.toContain("a1B2c3D4");

      const asset = await fetch(`http://127.0.0.1:${gatewayPort}${info.path}app/ui.js`);
      expect(await asset.text()).toBe("upstream:/app/ui.js");
    } finally {
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("proxies the noVNC WebSocket through the same gateway path", async () => {
    const upstream = createServer();
    const upstreamSockets = new WebSocketServer({ server: upstream });
    upstreamSockets.on("connection", (socket) => {
      socket.on("message", (message) => socket.send(`upstream:${String(message)}`));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;
    startBackend.mockResolvedValueOnce({
      mode: "local",
      noVncPort: upstreamPort,
      stop: backendStop,
    });
    const info = await startBrowserLogin({ profile: "client-one" });

    const gateway = createServer();
    gateway.on("upgrade", (req, socket, head) => {
      if (!handleBrowserLoginUpgrade(req, socket, head)) socket.destroy();
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    const gatewayPort = (gateway.address() as AddressInfo).port;
    const client = new WebSocket(`ws://127.0.0.1:${gatewayPort}${info.path}websockify`);
    try {
      await new Promise<void>((resolve, reject) => {
        client.once("open", () => resolve());
        client.once("error", reject);
      });
      client.send("hello");
      await expect(
        new Promise<string>((resolve, reject) => {
          client.once("message", (message) => resolve(String(message)));
          client.once("error", reject);
        }),
      ).resolves.toBe("upstream:hello");
    } finally {
      client.close();
      upstreamSockets.close();
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});
