import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedGatewayAuth } from "./auth.js";
import { PUBLIC_URL_HTTP_PATH, handlePublicUrlHttpRequest, type PublicUrlHttpDeps } from "./public-url-http.js";

// The real token check runs: the route is only as safe as who can reach it.
const GATEWAY_TOKEN = "test-gateway-token-public-url-0123456789";

let auth: ResolvedGatewayAuth = { mode: "token", token: GATEWAY_TOKEN, allowTailscale: false };
let configured: string | undefined;
let env: NodeJS.ProcessEnv = {};
const writeConfigured = vi.fn<(url: string) => Promise<boolean>>();
const scheduleRestart = vi.fn<(clientIp: string | undefined) => void>();

const deps: PublicUrlHttpDeps = {
  get env() {
    return env;
  },
  readConfigured: () => configured,
  writeConfigured: (url) => writeConfigured(url),
  scheduleRestart: (clientIp) => scheduleRestart(clientIp),
};

let base = "";
let server: ReturnType<typeof createServer> | undefined;

beforeAll(async () => {
  server = createServer((req, res) => {
    void handlePublicUrlHttpRequest(req, res, { auth, deps }).then((handled) => {
      if (!handled) {
        res.statusCode = 404;
        res.end("not found");
      }
    });
  });
  const listening = server;
  await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server?.close((err) => (err ? reject(err) : resolve())));
});

beforeEach(() => {
  auth = { mode: "token", token: GATEWAY_TOKEN, allowTailscale: false };
  configured = undefined;
  env = {};
  writeConfigured.mockReset();
  writeConfigured.mockImplementation(async (url) => {
    const changed = url !== configured;
    configured = url;
    return changed;
  });
  scheduleRestart.mockReset();
});

function post(body: unknown, init: { token?: string | null; path?: string; raw?: string } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const token = init.token === undefined ? GATEWAY_TOKEN : init.token;
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  return fetch(`${base}${init.path ?? PUBLIC_URL_HTTP_PATH}`, {
    method: "POST",
    headers,
    body: init.raw ?? JSON.stringify(body),
  });
}

function get(token: string | null = GATEWAY_TOKEN) {
  return fetch(`${base}${PUBLIC_URL_HTTP_PATH}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

describe("POST /platform/public-url", () => {
  it("writes the origin, schedules the in-process restart and answers 202", async () => {
    const res = await post({ url: "https://Owner.example.com/" });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ publicUrl: "https://owner.example.com", changed: true, restarting: true });
    expect(writeConfigured).toHaveBeenCalledWith("https://owner.example.com");
    expect(scheduleRestart).toHaveBeenCalledTimes(1);
  });

  it("is safe to repeat: the same address again writes nothing and restarts nothing", async () => {
    configured = "https://owner.example.com";
    const res = await post({ url: "https://owner.example.com" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ publicUrl: "https://owner.example.com", changed: false, restarting: false });
    expect(scheduleRestart).not.toHaveBeenCalled();
  });

  it("refuses when the environment sets the address, since the config entry would change nothing", async () => {
    env = { PLAYER_ONE_PUBLIC_URL: "https://env.example.com" };
    const res = await post({ url: "https://owner.example.com" });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("public_url_set_by_environment");
    expect(writeConfigured).not.toHaveBeenCalled();
    expect(scheduleRestart).not.toHaveBeenCalled();
  });

  it("answers 500 and restarts nothing when the config write fails", async () => {
    writeConfigured.mockRejectedValueOnce(new Error("disk full"));
    const res = await post({ url: "https://owner.example.com" });
    expect(res.status).toBe(500);
    expect(scheduleRestart).not.toHaveBeenCalled();
  });

  it.each([
    { name: "no url", body: {} },
    { name: "a non-string url", body: { url: ["https://owner.example.com"] } },
    { name: "a javascript url", body: { url: "javascript:alert(1)" } },
    { name: "a file url", body: { url: "file:///etc/passwd" } },
    { name: "credentials", body: { url: "https://user:pass@owner.example.com" } },
    { name: "a path", body: { url: "https://owner.example.com/app" } },
    { name: "an encoded traversal", body: { url: "https://owner.example.com/%2e%2e%2f%2e%2e%2f" } },
    { name: "a query", body: { url: "https://owner.example.com/?a=b" } },
    { name: "a bind address", body: { url: "http://0.0.0.0:18789" } },
    { name: "a null body", body: null },
  ])("refuses $name with 400 and writes nothing", async ({ body }) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(writeConfigured).not.toHaveBeenCalled();
    expect(scheduleRestart).not.toHaveBeenCalled();
  });

  it("refuses a body that is not JSON", async () => {
    const res = await post(undefined, { raw: "url=https://owner.example.com" });
    expect(res.status).toBe(400);
    expect(writeConfigured).not.toHaveBeenCalled();
  });

  it("refuses an oversized body", async () => {
    // The body reader may drop the connection before the client reads the 413.
    const res = await post({ url: "https://owner.example.com", pad: "x".repeat(16 * 1024) }).catch(() => null);
    if (res) {
      expect(res.status).toBe(413);
    }
    expect(writeConfigured).not.toHaveBeenCalled();
    expect(scheduleRestart).not.toHaveBeenCalled();
  });
});

describe("who may call it", () => {
  it.each([
    { name: "no token", token: null },
    { name: "a wrong token", token: "not-the-gateway-token" },
    { name: "the token with a suffix", token: `${GATEWAY_TOKEN}x` },
    { name: "a scoped API key", token: "ek_0123456789abcdef0123456789abcdef" },
  ])("refuses $name on POST and writes nothing", async ({ token }) => {
    const res = await post({ url: "https://owner.example.com" }, { token });
    expect(res.status).toBe(401);
    expect(writeConfigured).not.toHaveBeenCalled();
    expect(scheduleRestart).not.toHaveBeenCalled();
  });

  it("refuses a GET with no token", async () => {
    const res = await get(null);
    expect(res.status).toBe(401);
  });

  it("stays closed when the gateway runs with auth mode none", async () => {
    auth = { mode: "none", allowTailscale: false };
    const res = await post({ url: "https://owner.example.com" }, { token: null });
    expect(res.status).toBe(401);
    expect(writeConfigured).not.toHaveBeenCalled();
  });
});

describe("GET /platform/public-url", () => {
  it("reports no address", async () => {
    expect(await (await get()).json()).toEqual({ publicUrl: null, source: null });
  });

  it("reports the config entry", async () => {
    configured = "https://owner.example.com";
    expect(await (await get()).json()).toEqual({ publicUrl: "https://owner.example.com", source: "config" });
  });

  it("reports the environment, which wins", async () => {
    configured = "https://owner.example.com";
    env = { PLAYER_ONE_GATEWAY_PUBLIC_URL: "https://gw.example.com" };
    expect(await (await get()).json()).toEqual({ publicUrl: "https://gw.example.com", source: "env" });
  });
});

describe("routing", () => {
  it("answers 405 for another method", async () => {
    const res = await fetch(`${base}${PUBLIC_URL_HTTP_PATH}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${GATEWAY_TOKEN}` },
    });
    expect(res.status).toBe(405);
  });

  it.each(["/platform/public-url/", "/api/platform/public-url", "/platform/Public-Url", "/platform/public-url%2F"])(
    "does not claim %s",
    async (path) => {
      const res = await post({ url: "https://owner.example.com" }, { path });
      expect(res.status).toBe(404);
      expect(writeConfigured).not.toHaveBeenCalled();
    },
  );
});
