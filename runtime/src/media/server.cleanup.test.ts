// The standalone media host's two sweeps over the media directory. Its cleanup
// timer used to be a `setInterval` that every `attachMediaRoutes` call started
// and nothing kept or cleared, so each attach leaked one more. In a gateway
// process that timer, and the sweep `saveMediaSource` runs before each save,
// would delete gateway media after two minutes, long before `media.ttlHours`,
// sweeping a directory the gateway's own `media-cleanup` job already sweeps.
// Only the two interval functions are faked: the sweeps are real, on a
// temporary state directory, and file ages are measured on the real clock, so
// every TTL here leaves minutes of slack.

import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetPeriodicTasksForTest } from "../infra/periodic-tasks.js";
import { __resetGatewayMediaRetentionForTest, markGatewayMediaRetention } from "./gateway-retention.js";
import { ensureMediaHosted } from "./host.js";
import { attachMediaRoutes, startMediaServer } from "./server.js";
import { cleanOldMedia, getMediaDir } from "./store.js";

const mocks = vi.hoisted(() => ({
  sweeps: [] as Promise<unknown>[],
  info: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("./store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./store.js")>();
  return {
    ...actual,
    // The real sweep, recorded, so a test can wait for the one a tick started.
    cleanOldMedia: vi.fn((...args: Parameters<typeof actual.cleanOldMedia>) => {
      const sweep = actual.cleanOldMedia(...args);
      mocks.sweeps.push(sweep);
      return sweep;
    }),
  };
});

vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) =>
      subsystem === "media/server"
        ? { ...actual.createSubsystemLogger(subsystem), info: mocks.info, warn: mocks.warn }
        : actual.createSubsystemLogger(subsystem),
  };
});

// ensureMediaHosted asks Tailscale for the host name it puts in the URL.
vi.mock("../infra/tailscale.js", () => ({ getTailnetHostname: vi.fn(async () => "tailnet-host") }));

const HOST_TTL_MS = 10 * 60_000;
// The host's TTL when it is given none it can use, and the save-time sweep's.
const DEFAULT_HOST_TTL_MS = 2 * 60_000;
const GATEWAY_TTL_MS = 6 * 60 * 60_000;
// Older than either host TTL, far younger than the gateway's.
const MEDIA_AGE_MS = 30 * 60_000;

const quietRuntime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };

let stateDir = "";

async function writeMedia(name: string, ageMs: number): Promise<string> {
  const file = path.join(getMediaDir(), name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, "media");
  const at = (Date.now() - ageMs) / 1000;
  await fs.utimes(file, at, at);
  return file;
}

async function exists(file: string): Promise<boolean> {
  return await fs.stat(file).then(
    () => true,
    () => false,
  );
}

/** Runs `intervals` cleanup ticks and waits for every sweep they started. */
async function runTicks(intervals: number): Promise<void> {
  vi.advanceTimersByTime(HOST_TTL_MS * intervals);
  await Promise.allSettled(mocks.sweeps);
  // A turn of the loop, so a failed sweep's handler has run too.
  await new Promise<void>((resolve) => setImmediate(resolve));
}

/** Holds a port with a plain server, on `host` or on every address. */
async function holdPort(host?: string): Promise<net.Server> {
  const holder = net.createServer();
  await new Promise<void>((resolve) => (host ? holder.listen(0, host, resolve) : holder.listen(0, resolve)));
  return holder;
}

function portOf(server: net.Server): number {
  return (server.address() as AddressInfo).port;
}

async function close(server: net.Server): Promise<void> {
  await new Promise((resolve) => server.close(resolve));
}

/** GETs a path from a server on loopback, with node:http so no fetch stub is in the way. */
async function get(server: net.Server, urlPath: string): Promise<{ status: number; body: string }> {
  return await new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port: portOf(server), path: urlPath }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      })
      .on("error", reject);
  });
}

beforeEach(async () => {
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-media-cleanup-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  vi.mocked(cleanOldMedia).mockClear();
  mocks.sweeps.length = 0;
  mocks.info.mockClear();
  mocks.warn.mockClear();
  __resetGatewayMediaRetentionForTest();
});

afterEach(async () => {
  vi.useRealTimers();
  __resetGatewayMediaRetentionForTest();
  __resetPeriodicTasksForTest();
  await fs.rm(stateDir, { recursive: true, force: true });
});

describe("media host cleanup timer", () => {
  it("arms one cleanup timer however many times the routes are attached", () => {
    const app = express();
    const attached = Array.from({ length: 5 }, () => attachMediaRoutes(app, HOST_TTL_MS));

    expect(vi.getTimerCount()).toBe(1);

    for (const media of attached) {
      media.stopCleanup();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the timer when the host closes", async () => {
    const server = await startMediaServer(0, HOST_TTL_MS);
    expect(vi.getTimerCount()).toBe(1);

    await close(server);

    expect(vi.getTimerCount()).toBe(0);
    await runTicks(3);
    expect(cleanOldMedia).not.toHaveBeenCalled();
  });

  // A listen error emits no 'close', so the error branch is all that clears it.
  it("clears the timer when the host fails to listen", async () => {
    const holder = await holdPort("127.0.0.1");

    await expect(startMediaServer(portOf(holder), HOST_TTL_MS, quietRuntime)).rejects.toMatchObject({
      code: "EADDRINUSE",
    });

    expect(vi.getTimerCount()).toBe(0);
    await close(holder);
  });

  it("still cleans in a standalone process: one sweep per interval, older media removed, newer media kept", async () => {
    const app = express();
    const first = attachMediaRoutes(app, HOST_TTL_MS);
    attachMediaRoutes(app, HOST_TTL_MS);
    const stale = await writeMedia("stale.png", MEDIA_AGE_MS);
    const fresh = await writeMedia("fresh.png", 0);

    await runTicks(1);

    expect(cleanOldMedia).toHaveBeenCalledTimes(1);
    expect(cleanOldMedia).toHaveBeenCalledWith(HOST_TTL_MS, { recursive: false });
    expect(await exists(stale)).toBe(false);
    expect(await exists(fresh)).toBe(true);
    expect(mocks.info).not.toHaveBeenCalled();

    first.stopCleanup();
  });

  // The interval is read off the faked setInterval rather than by advancing the
  // clock: a faked interval of 0 would fire for ever inside one advance.
  it.each([0, -1, Number.NaN])("waits the default TTL between sweeps when given a TTL of %s", async (ttlMs) => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const media = attachMediaRoutes(express(), ttlMs);
    try {
      expect(vi.getTimerCount()).toBe(1);
      expect(setIntervalSpy).toHaveBeenCalledTimes(1);
      expect(setIntervalSpy.mock.calls[0]?.[1]).toBe(DEFAULT_HOST_TTL_MS);
    } finally {
      setIntervalSpy.mockRestore();
    }

    vi.advanceTimersByTime(DEFAULT_HOST_TTL_MS);
    await Promise.allSettled(mocks.sweeps);
    expect(cleanOldMedia).toHaveBeenCalledTimes(1);
    expect(cleanOldMedia).toHaveBeenCalledWith(DEFAULT_HOST_TTL_MS, { recursive: false });

    media.stopCleanup();
  });

  it("serves media younger than the default TTL when given a TTL of 0, rather than expiring it", async () => {
    await writeMedia("recent.png", 10_000);
    const server = await startMediaServer(0, 0, quietRuntime);
    try {
      expect(await get(server, "/media/recent.png")).toEqual({ status: 200, body: "media" });
    } finally {
      await close(server);
    }
  });

  it.each([
    { gatewayTtlMs: GATEWAY_TTL_MS, logged: String(GATEWAY_TTL_MS) },
    { gatewayTtlMs: null, logged: "none" },
  ])(
    "keeps media younger than the configured TTL in the gateway process (gateway TTL $logged)",
    async ({ gatewayTtlMs, logged }) => {
      markGatewayMediaRetention({ ttlMs: gatewayTtlMs });
      const file = await writeMedia("gateway-media.png", MEDIA_AGE_MS);

      const app = express();
      attachMediaRoutes(app, HOST_TTL_MS);
      attachMediaRoutes(app, HOST_TTL_MS);

      expect(vi.getTimerCount()).toBe(0);
      await runTicks(5);
      expect(cleanOldMedia).not.toHaveBeenCalled();
      expect(await exists(file)).toBe(true);
      // Said once per host, however many attaches asked for a timer.
      expect(mocks.info).toHaveBeenCalledTimes(1);
      expect(mocks.info.mock.calls[0]?.[0]).toContain("evt=media_host_cleanup_deferred owner=gateway");
      expect(mocks.info.mock.calls[0]?.[0]).toContain(`host_ttl_ms=${HOST_TTL_MS} gateway_ttl_ms=${logged}`);
    },
  );

  it("stands its timer down at the next tick when the gateway starts after the host", async () => {
    const server = await startMediaServer(0, HOST_TTL_MS);
    const file = await writeMedia("gateway-media.png", MEDIA_AGE_MS);
    expect(vi.getTimerCount()).toBe(1);

    markGatewayMediaRetention({ ttlMs: GATEWAY_TTL_MS });
    await runTicks(3);

    expect(cleanOldMedia).not.toHaveBeenCalled();
    expect(await exists(file)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    await close(server);
  });

  it("logs a failed sweep and keeps its timer for the next one", async () => {
    vi.mocked(cleanOldMedia).mockImplementationOnce(() => {
      const failed = Promise.reject(new Error("EACCES: permission denied"));
      mocks.sweeps.push(failed);
      return failed;
    });
    const media = attachMediaRoutes(express(), HOST_TTL_MS);

    await runTicks(1);

    expect(mocks.warn).toHaveBeenCalledTimes(1);
    expect(mocks.warn.mock.calls[0]?.[0]).toContain("evt=media_host_cleanup_failed");
    expect(mocks.warn.mock.calls[0]?.[0]).toContain("EACCES: permission denied");
    expect(vi.getTimerCount()).toBe(1);

    media.stopCleanup();
  });
});

// ensureMediaHosted saves first, and the save sweeps the directory with the
// host's two-minute TTL: top-level files and the first level of subdirectories,
// where the gateway's channels keep their inbound and outbound media. The port
// is held by another server, as the webhook server would hold it, so the call
// starts no host of its own.
describe("media host save-time sweep", () => {
  async function hostOneFile(): Promise<string> {
    const source = path.join(stateDir, "outgoing.png");
    await fs.writeFile(source, "outgoing");
    const holder = await holdPort();
    try {
      const hosted = await ensureMediaHosted(source, { port: portOf(holder), runtime: quietRuntime });
      expect(hosted.url).toBe(`https://tailnet-host/media/${hosted.id}`);
      return path.join(getMediaDir(), hosted.id);
    } finally {
      await close(holder);
    }
  }

  it.each([
    { gatewayTtlMs: GATEWAY_TTL_MS, logged: String(GATEWAY_TTL_MS) },
    { gatewayTtlMs: null, logged: "none" },
  ])(
    "keeps media younger than the configured TTL in the gateway process (gateway TTL $logged)",
    async ({ gatewayTtlMs }) => {
      markGatewayMediaRetention({ ttlMs: gatewayTtlMs });
      const topLevel = await writeMedia("gateway-media.png", MEDIA_AGE_MS);
      const inbound = await writeMedia(path.join("inbound", "gateway-inbound.png"), MEDIA_AGE_MS);

      const saved = await hostOneFile();

      expect(await exists(saved)).toBe(true);
      expect(await exists(topLevel)).toBe(true);
      expect(await exists(inbound)).toBe(true);
    },
  );

  it("still cleans in a standalone process: older media removed, newer media kept", async () => {
    const topLevel = await writeMedia("stale.png", MEDIA_AGE_MS);
    const inbound = await writeMedia(path.join("inbound", "stale-inbound.png"), MEDIA_AGE_MS);
    const fresh = await writeMedia("fresh.png", 0);

    const saved = await hostOneFile();

    expect(await exists(saved)).toBe(true);
    expect(await exists(topLevel)).toBe(false);
    expect(await exists(inbound)).toBe(false);
    expect(await exists(fresh)).toBe(true);
  });
});
