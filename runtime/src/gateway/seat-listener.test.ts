/**
 * The seat listener: where a harness the gateway runs on this machine calls the
 * model endpoint with its session's seat key. Every request here arrives from
 * 127.0.0.1, so each invariant is what keeps another process on this machine
 * from passing for a local client: only the endpoint's model routes, only a
 * harness session's seat key its gate passes (whatever the gateway's auth
 * mode; never a machine seat key an older build made), nothing local, trusted
 * or exempt from the rate limit, no identity header read, no upgrade, and a
 * loopback listener on a port the OS picks.
 */

import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import openaiCodexPlugin from "../../extensions/openai-codex/index.js";
import openaiPlugin from "../../extensions/openai/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import { endHarnessSessionKey } from "../seat-keys/harness-session.js";
import {
  HARNESS_SESSION,
  harnessSessionKey,
  setUpSeatKeyWorld,
  settle,
  storeMachineSeatKey,
  tearDownSeatKeyWorld,
} from "../seat-keys/seat-keys.test-helpers.js";
import { createApiKey, listApiKeys } from "./api-keys-store.js";
import {
  closeSeatListenerForTests,
  ensureSeatListener,
  listenSeatListener,
  type ProxyHandler,
  SEAT_LISTENER_HOST,
  SEAT_LISTENER_LIMITS,
  seatListenerAddressForTests,
  seatListenerDeps,
} from "./seat-listener.js";

// The OpenAI plugin through vitest's own import, not the plugin loader: the model-list check calls
// listProtocolProxyModels -> carriesNonApiKeyCredential -> resolveProviderCarriesSignIn, which would otherwise
// jiti-transpile extensions/openai/index.ts and the runtime source graph behind it on one core (50-70 s alone on
// runner-host, tipping past the 120 s timeout on a busy shard; test/helpers/bundled-provider-plugins.ts).
vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([openaiPlugin, openaiCodexPlugin]);

let config: PlayerOneConfig = {};
let server: http.Server | undefined;
let seen: Record<string, string | string[] | undefined>[] = [];

/**
 * A listener built with the gateway's own deps (`seatListenerDeps`: its rate limiter and its seat-key
 * test), with this test's config, and the endpoint handler unless a case hands in a spy.
 */
async function open(handleProxy?: ProxyHandler): Promise<number> {
  const deps = await seatListenerDeps();
  server = await listenSeatListener({
    ...deps,
    loadConfig: () => config,
    ...(handleProxy ? { handleProxy } : {}),
  });
  return (server.address() as AddressInfo).port;
}

function request(
  port: number,
  pathname: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: pathname, method: "GET", headers }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** A harness session's seat key, as the harness presents it. */
async function seatToken(): Promise<string> {
  return (await harnessSessionKey()).token;
}

const MODELS = "/proxy/openai/v1/models";

beforeEach(async () => {
  config = {};
  seen = [];
  await setUpSeatKeyWorld();
});

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
  await closeSeatListenerForTests();
  await tearDownSeatKeyWorld();
});

describe("the seat listener", () => {
  it("opens the process's listener once, on 127.0.0.1, at a port the OS picks, however many ask at once", async () => {
    const ports = await Promise.all([ensureSeatListener(), ensureSeatListener(), ensureSeatListener()]);
    expect(new Set(ports).size).toBe(1);
    expect(ports[0]).toBeGreaterThan(0);
    expect(await ensureSeatListener()).toBe(ports[0]);
    const address = await seatListenerAddressForTests();
    expect(address?.address).toBe(SEAT_LISTENER_HOST);
    expect(address?.port).toBe(ports[0]);
  });

  it("closes connections past its cap at once, and has an error handler so an accept failure cannot crash the process", async () => {
    const port = await open();
    expect(server?.maxConnections).toBe(SEAT_LISTENER_LIMITS.maxConnections);
    expect(server?.listenerCount("error")).toBeGreaterThan(0);
    const held: net.Socket[] = [];
    try {
      for (let i = 0; i < SEAT_LISTENER_LIMITS.maxConnections; i += 1) {
        held.push(
          await new Promise<net.Socket>((resolve, reject) => {
            const socket = net.connect({ host: "127.0.0.1", port }, () => resolve(socket));
            socket.on("error", reject);
          }),
        );
      }
      // Each held connection is accepted before the next is counted.
      await new Promise((resolve) => setTimeout(resolve, 200));
      const closed = await new Promise<boolean>((resolve) => {
        const extra = net.connect({ host: "127.0.0.1", port });
        const timer = setTimeout(() => {
          extra.destroy();
          resolve(false);
        }, 3_000);
        extra.on("close", () => {
          clearTimeout(timer);
          resolve(true);
        });
        extra.on("error", () => undefined);
      });
      expect(closed).toBe(true);
    } finally {
      for (const socket of held) {
        socket.destroy();
      }
    }
  });

  it("serves a seat key its gate passes on the model routes, and stops serving it when its session ends", async () => {
    const port = await open();
    const token = await seatToken(); // secret-scan-ok: minted in a temp database
    const served = await request(port, MODELS, { authorization: `Bearer ${token}` });
    // Past authentication: the model list, or the catalogue's own 503 in a world with no providers.
    expect([200, 503]).toContain(served.status);
    await endHarnessSessionKey(HARNESS_SESSION, "released");
    await settle();
    expect((await request(port, MODELS, { authorization: `Bearer ${token}` })).status).toBe(401);
  });

  it("refuses a machine seat key an older build left live, by its kind as well as at its gate", async () => {
    const port = await open();
    const deps = await seatListenerDeps();
    const machine = await storeMachineSeatKey(); // secret-scan-ok: minted in a temp database
    expect(deps.isSeatKey(machine.keyId)).toBe(false);
    expect((await request(port, MODELS, { authorization: `Bearer ${machine.token}` })).status).toBe(401);
  });

  it.each([
    ["no key", {}],
    ["the gateway's token", { authorization: "Bearer gateway-token-for-this-test" }],
    ["a password", { "x-api-key": "a-password" }],
  ] as const)("refuses %s", async (_what, headers) => {
    config = { gateway: { auth: { mode: "token", token: "gateway-token-for-this-test" } } } as PlayerOneConfig; // secret-scan-ok: a made-up token for this test
    const port = await open();
    expect((await request(port, MODELS, { ...headers })).status).toBe(401);
  });

  it("refuses an ordinary completions key as a failed attempt: it counts towards the lockout and is not metered as a use", async () => {
    // The process's own listener, built as the gateway builds it.
    const port = await ensureSeatListener();
    const { record, token } = createApiKey({ name: "an operator key", scopes: ["completions"] }); // secret-scan-ok: minted in a temp database
    const statuses: number[] = [];
    for (let i = 0; i < 11; i += 1) {
      statuses.push((await request(port, MODELS, { authorization: `Bearer ${token}` })).status);
    }
    expect(statuses.slice(0, 10).every((status) => status === 401)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
    const after = listApiKeys().find((key) => key.id === record.id);
    expect(after?.useCount).toBe(0);
    expect(after?.lastUsedAt ?? null).toBeNull();
  });

  it("refuses a request with no seat key under auth mode none, where the main port would let a local client in", async () => {
    config = { gateway: { auth: { mode: "none" }, bind: "loopback" } } as PlayerOneConfig;
    const port = await open();
    expect((await request(port, MODELS)).status).toBe(401);
    expect((await request(port, "/")).status).toBe(404);
  });

  it("refuses a forged user under trusted-proxy with 127.0.0.1 trusted, and never reads the user header", async () => {
    config = {
      gateway: {
        auth: { mode: "trusted-proxy", trustedProxy: { userHeader: "x-remote-user", requiredHeaders: ["x-proxy-ok"] } },
        trustedProxies: ["127.0.0.1"],
      },
    } as PlayerOneConfig;
    const port = await open();
    const forged = { "x-remote-user": "operator@example.com", "x-proxy-ok": "1", "x-forwarded-for": "127.0.0.1" };
    expect((await request(port, MODELS, forged)).status).toBe(401);
  });

  it("removes every forwarding and identity header before the endpoint reads the request", async () => {
    config = {
      gateway: {
        auth: { mode: "trusted-proxy", trustedProxy: { userHeader: "X-Remote-User", requiredHeaders: ["X-Proxy-Ok"] } },
      },
    } as PlayerOneConfig;
    const port = await open(async (req, res) => {
      seen.push({ ...req.headers });
      res.end("ok");
      return true;
    });
    await request(port, MODELS, {
      "x-forwarded-for": "10.0.0.9",
      "x-forwarded-host": "operator.example.com",
      "x-forwarded-proto": "https",
      "x-real-ip": "10.0.0.9",
      forwarded: "for=10.0.0.9",
      "tailscale-user-login": "operator@example.com",
      "x-remote-user": "operator@example.com",
      "x-proxy-ok": "1",
      authorization: "Bearer ek_kept",
    });
    expect(seen).toHaveLength(1);
    const names = Object.keys(seen[0]);
    for (const stripped of [
      "x-forwarded-for",
      "x-forwarded-host",
      "x-forwarded-proto",
      "x-real-ip",
      "forwarded",
      "tailscale-user-login",
      "x-remote-user",
      "x-proxy-ok",
    ]) {
      expect(names).not.toContain(stripped);
    }
    expect(seen[0].authorization).toBe("Bearer ek_kept");
  });

  it("counts failed keys from 127.0.0.1 and locks them out, where the main port exempts loopback", async () => {
    // The process's own listener, built as the gateway builds it: no loopback exemption.
    const port = await ensureSeatListener();
    const statuses: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      statuses.push(
        (await request(port, MODELS, { authorization: `Bearer ek_not_a_key_${i}_${"x".repeat(30)}` })).status,
      );
    }
    expect(statuses.slice(0, 10).every((status) => status === 401)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });

  it.each(["/", "/health", "/v1/chat/completions", "/__jobs__/vault/capture/begin", "/proxy/openai", "/hooks/x"])(
    "answers 404 to %s, even with a working seat key",
    async (pathname) => {
      const port = await open();
      const token = await seatToken(); // secret-scan-ok: minted in a temp database
      expect((await request(port, pathname, { authorization: `Bearer ${token}` })).status).toBe(404);
    },
  );

  it("answers 404 to every path when the endpoint is switched off", async () => {
    config = { gateway: { http: { endpoints: { proxy: { enabled: false } } } } } as PlayerOneConfig;
    const port = await open();
    const token = await seatToken(); // secret-scan-ok: minted in a temp database
    expect((await request(port, MODELS, { authorization: `Bearer ${token}` })).status).toBe(404);
  });

  it.each([
    [
      "a WebSocket upgrade",
      "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
    ],
    [
      "a WebSocket upgrade on a model path",
      `GET ${MODELS} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    ],
    ["CONNECT", "CONNECT 127.0.0.1:22 HTTP/1.1\r\nHost: 127.0.0.1:22\r\n\r\n"],
  ])("refuses %s with 404 and closes", async (_what, raw) => {
    const port = await open();
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = net.connect({ host: "127.0.0.1", port }, () => socket.write(raw));
      let text = "";
      socket.on("data", (chunk) => (text += chunk));
      socket.on("end", () => resolve(text));
      socket.on("error", reject);
    });
    expect(answer.startsWith("HTTP/1.1 404")).toBe(true);
  });
});
