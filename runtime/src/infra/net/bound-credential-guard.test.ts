import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Agent, fetch as undiciFetch, request as undiciRequest } from "undici";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import {
  BoundCredentialDestinationError,
  bindCredential,
  findBoundCredentialViolation,
  guardDispatcher,
  installBoundCredentialGuard,
  requestOrigin,
  resetBoundCredentialsForTests,
  uninstallBoundCredentialGuardForTests,
} from "./bound-credential-guard.js";

// T-1206: a router's client key goes to its router alone, whatever built the request.
const ROUTER_KEY = "router-client-key-fixture-0001"; // secret-scan-ok: test fixture, not a credential
const OTHER_KEY = "provider-key-fixture-0002"; // secret-scan-ok: test fixture, not a credential

type Listening = { server: Server; origin: string; hits: string[] };

async function listen(): Promise<Listening> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, origin: `http://127.0.0.1:${port}`, hits };
}

let router: Listening;
let provider: Listening;

beforeAll(async () => {
  router = await listen();
  provider = await listen();
  installBoundCredentialGuard();
});

afterAll(async () => {
  uninstallBoundCredentialGuardForTests();
  await new Promise((resolve) => router.server.close(resolve));
  await new Promise((resolve) => provider.server.close(resolve));
});

afterEach(() => {
  resetBoundCredentialsForTests();
  router.hits.length = 0;
  provider.hits.length = 0;
});

function bindToRouter(source: "vault-binding" | "connection" = "connection"): void {
  bindCredential({
    value: ROUTER_KEY,
    label: "anthropic:via:cliproxy:a5",
    source,
    origins: () => [`${router.origin}/v1`],
  });
}

describe("findBoundCredentialViolation", () => {
  it("passes every request while nothing is bound", () => {
    expect(findBoundCredentialViolation("https://api.anthropic.com/v1/messages", { "x-api-key": ROUTER_KEY })).toBe(
      undefined,
    );
  });

  it("refuses a bound key in any header shape, or in the URL, on its way to another origin", () => {
    bindToRouter();
    const url = "https://api.anthropic.com/v1/messages";
    expect(findBoundCredentialViolation(url, { "x-api-key": ROUTER_KEY })?.host).toBe("https://api.anthropic.com");
    expect(findBoundCredentialViolation(url, ["authorization", `Bearer ${ROUTER_KEY}`])).toBeDefined();
    expect(findBoundCredentialViolation(url, [["authorization", `Bearer ${ROUTER_KEY}`]])).toBeDefined();
    expect(findBoundCredentialViolation(url, new Headers({ authorization: `Bearer ${ROUTER_KEY}` }))).toBeDefined();
    expect(findBoundCredentialViolation(url, { "x-goog-api-key": [ROUTER_KEY] })).toBeDefined();
    expect(
      findBoundCredentialViolation(url, new Map([["authorization", `Bearer ${ROUTER_KEY}`]]).entries()),
    ).toBeDefined();
    expect(
      findBoundCredentialViolation(`https://generativelanguage.googleapis.com/v1beta/models?key=${ROUTER_KEY}`),
    ).toBeDefined();
    expect(findBoundCredentialViolation(`https://example.com/?key=${encodeURIComponent(ROUTER_KEY)}%20`)).toBeDefined();
  });

  it("lets the bound key go to its own origin, on any path, and over a WebSocket to it", () => {
    bindToRouter();
    expect(findBoundCredentialViolation(`${router.origin}/v1/messages`, { "x-api-key": ROUTER_KEY })).toBe(undefined);
    expect(findBoundCredentialViolation(`${router.origin}/v1beta/models`, { "x-api-key": ROUTER_KEY })).toBe(undefined);
    const wsUrl = router.origin.replace("http:", "ws:");
    expect(findBoundCredentialViolation(`${wsUrl}/v1/responses`, { authorization: `Bearer ${ROUTER_KEY}` })).toBe(
      undefined,
    );
    expect(
      findBoundCredentialViolation("wss://api.openai.com/v1/responses", { authorization: `Bearer ${ROUTER_KEY}` }),
    ).toBeDefined();
  });

  it("passes other credentials anywhere", () => {
    bindToRouter();
    expect(findBoundCredentialViolation("https://api.anthropic.com/v1/messages", { "x-api-key": OTHER_KEY })).toBe(
      undefined,
    );
  });

  it("compares the origin: scheme, host and port", () => {
    bindToRouter();
    const port = new URL(router.origin).port;
    expect(findBoundCredentialViolation(`https://127.0.0.1:${port}/v1`, { "x-api-key": ROUTER_KEY })).toBeDefined();
    expect(
      findBoundCredentialViolation(`http://127.0.0.2:${Number(port) + 1}/v1`, { "x-api-key": ROUTER_KEY }),
    ).toBeDefined();
    expect(findBoundCredentialViolation(`http://example.com:${port}/v1`, { "x-api-key": ROUTER_KEY })).toBeDefined();
    expect(findBoundCredentialViolation("http://127.0.0.1:1/v1", { "x-api-key": ROUTER_KEY })).toBeDefined();
    expect(requestOrigin("wss://Api.OpenAI.com:443/v1")).toBe("https://api.openai.com");
  });

  it("lets a loopback-bound key go to the same port under any loopback name, and never widens another binding", () => {
    bindToRouter("vault-binding");
    const port = new URL(router.origin).port;
    for (const host of ["localhost", "[::1]", "127.0.0.1", "127.1.2.3"]) {
      expect(findBoundCredentialViolation(`http://${host}:${port}/v1`, { "x-api-key": ROUTER_KEY })).toBe(undefined);
    }
    expect(
      findBoundCredentialViolation(`http://localhost:${Number(port) + 1}/v1`, { "x-api-key": ROUTER_KEY }),
    ).toBeDefined();
    expect(findBoundCredentialViolation(`https://localhost:${port}/v1`, { "x-api-key": ROUTER_KEY })).toBeDefined();
    resetBoundCredentialsForTests();
    bindCredential({
      value: ROUTER_KEY,
      label: "r",
      source: "vault-binding",
      origins: () => ["http://router.internal:8317/v1"],
    });
    expect(findBoundCredentialViolation("http://localhost:8317/v1", { "x-api-key": ROUTER_KEY })).toBeDefined();
    expect(findBoundCredentialViolation("http://127.0.0.1:8317/v1", { "x-api-key": ROUTER_KEY })).toBeDefined();
  });

  it("keeps a Vault binding over a connection's later word", () => {
    bindToRouter("vault-binding");
    bindCredential({
      value: ROUTER_KEY,
      label: "cliproxy:default",
      source: "connection",
      origins: () => ["https://api.anthropic.com"],
    });
    expect(
      findBoundCredentialViolation("https://api.anthropic.com/v1/messages", { "x-api-key": ROUTER_KEY }),
    ).toBeDefined();
  });

  it("allows a value two connections share at either address, and a Vault binding stays strict", () => {
    bindCredential({
      value: ROUTER_KEY,
      label: "a",
      source: "connection",
      scope: "c1",
      origins: () => [router.origin],
    });
    bindCredential({
      value: ROUTER_KEY,
      label: "b",
      source: "connection",
      scope: "c2",
      origins: () => [provider.origin],
    });
    expect(findBoundCredentialViolation(`${router.origin}/v1`, { "x-api-key": ROUTER_KEY })).toBe(undefined);
    expect(findBoundCredentialViolation(`${provider.origin}/v1`, { "x-api-key": ROUTER_KEY })).toBe(undefined);
    expect(findBoundCredentialViolation("https://api.anthropic.com/v1", { "x-api-key": ROUTER_KEY })).toBeDefined();
    bindCredential({
      value: ROUTER_KEY,
      label: "v",
      source: "vault-binding",
      scope: "i1",
      origins: () => [router.origin],
    });
    bindCredential({
      value: ROUTER_KEY,
      label: "b",
      source: "connection",
      scope: "c2",
      origins: () => [provider.origin],
    });
    expect(findBoundCredentialViolation(`${router.origin}/v1`, { "x-api-key": ROUTER_KEY })).toBe(undefined);
    expect(findBoundCredentialViolation(`${provider.origin}/v1`, { "x-api-key": ROUTER_KEY })).toBeDefined();
  });

  it("decodes a Basic authorization value", () => {
    bindToRouter();
    const basic = `Basic ${Buffer.from(`user:${ROUTER_KEY}`).toString("base64")}`;
    expect(findBoundCredentialViolation("https://api.anthropic.com/v1", { authorization: basic })).toBeDefined();
    expect(findBoundCredentialViolation(`${router.origin}/v1`, { authorization: basic })).toBe(undefined);
  });

  it("refuses everywhere when the bound address cannot be read", () => {
    bindCredential({ value: ROUTER_KEY, label: "cliproxy:default", source: "connection", origins: () => [undefined] });
    expect(findBoundCredentialViolation(`${router.origin}/v1`, { "x-api-key": ROUTER_KEY })).toBeDefined();
  });

  it("never binds a value short enough to match by accident, and says so once", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    bindCredential({ value: "short-key", label: "cliproxy:tiny", source: "connection", origins: () => [] });
    bindCredential({ value: "short-key", label: "cliproxy:tiny", source: "connection", origins: () => [] });
    const lines = warn.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes("bound-credential-too-short"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("cliproxy:tiny");
    expect(lines[0]).not.toContain("short-key");
    warn.mockRestore();
    bindCredential({ value: "short", label: "x", source: "connection", origins: () => [] });
    expect(findBoundCredentialViolation("https://example.com/short", { a: "short" })).toBe(undefined);
  });
});

describe("the refusal", () => {
  it("names the account and the host, never the key", () => {
    const error = new BoundCredentialDestinationError("anthropic:via:cliproxy:a5", "https://api.anthropic.com");
    expect(error.message).toContain("anthropic:via:cliproxy:a5");
    expect(error.message).toContain("https://api.anthropic.com");
    expect(error.message).not.toContain(ROUTER_KEY);
  });
});

describe("where requests leave the process", () => {
  it("refuses Node's fetch to another origin before anything is sent, and lets it reach the router", async () => {
    bindToRouter();
    const refused = await fetch(`${provider.origin}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": ROUTER_KEY },
      body: "{}",
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(TypeError);
    expect((refused as { cause?: unknown }).cause).toBeInstanceOf(BoundCredentialDestinationError);
    expect(provider.hits).toEqual([]);

    const ok = await fetch(`${router.origin}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": ROUTER_KEY },
      body: "{}",
    });
    expect(ok.status).toBe(200);
    expect(router.hits).toEqual(["POST /v1/messages"]);
  });

  it("refuses through a dispatcher Arc builds itself", async () => {
    bindToRouter();
    const dispatcher = guardDispatcher(new Agent());
    const refused = await undiciFetch(`${provider.origin}/v1/messages`, {
      headers: { authorization: `Bearer ${ROUTER_KEY}` },
      dispatcher,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect((refused as { cause?: unknown }).cause).toBeInstanceOf(BoundCredentialDestinationError);
    expect(provider.hits).toEqual([]);
    await dispatcher.close();
  });

  it("refuses an http module request, and lets one to the router go", async () => {
    bindToRouter();
    const send = (origin: string) =>
      new Promise<number | Error>((resolve) => {
        const req = httpRequest(`${origin}/v1/models`, { headers: { "x-api-key": ROUTER_KEY } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", (error) => resolve(error));
        req.end();
      });
    const refused = await send(provider.origin);
    expect(refused).toBeInstanceOf(BoundCredentialDestinationError);
    expect(provider.hits).toEqual([]);
    expect(await send(router.origin)).toBe(200);
    expect(router.hits).toEqual(["GET /v1/models"]);
  });

  it("refuses a WebSocket upgrade carrying the key to another origin", async () => {
    bindToRouter();
    let connections = 0;
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    wss.on("connection", (socket) => {
      connections += 1;
      socket.close();
    });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const { port } = wss.address() as AddressInfo;
    const error = await new Promise<unknown>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/responses`, {
        headers: { authorization: `Bearer ${ROUTER_KEY}` },
      });
      ws.on("error", (err) => resolve(err));
      ws.on("open", () => {
        ws.close();
        resolve(undefined);
      });
    });
    await new Promise((resolve) => wss.close(resolve));
    expect(error).toBeInstanceOf(BoundCredentialDestinationError);
    expect(connections).toBe(0);
  });

  it("reads an http request's own host, not a Host header naming the router", async () => {
    bindToRouter();
    const routerHost = new URL(router.origin).host;
    const error = await new Promise<unknown>((resolve) => {
      const req = httpRequest(
        // Another host than the Host header names (both servers listen on 127.0.0.1, so the name differs).
        `${provider.origin.replace("127.0.0.1", "localhost")}/v1/models`,
        { headers: { host: routerHost, "x-api-key": ROUTER_KEY } },
        (res) => {
          res.resume();
          resolve(undefined);
        },
      );
      req.on("error", (err) => resolve(err));
      req.end();
    });
    expect(error).toBeInstanceOf(BoundCredentialDestinationError);
    expect(provider.hits).toEqual([]);
  });

  it("refuses a key in URL userinfo, which Node sends as Basic", async () => {
    bindToRouter();
    const target = new URL(`${provider.origin}/v1/models`);
    target.username = "u";
    target.password = ROUTER_KEY;
    const error = await new Promise<unknown>((resolve) => {
      const req = httpRequest(target, (res) => {
        res.resume();
        resolve(undefined);
      });
      req.on("error", (err) => resolve(err));
      req.end();
    });
    expect(error).toBeInstanceOf(BoundCredentialDestinationError);
    expect(provider.hits).toEqual([]);
  });

  it("reads an undici request's query, which is added after the check", async () => {
    bindToRouter();
    const dispatcher = guardDispatcher(new Agent());
    const refused = await undiciRequest(`${provider.origin}/v1beta/models`, {
      query: { key: ROUTER_KEY },
      dispatcher,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(BoundCredentialDestinationError);
    expect(provider.hits).toEqual([]);
    await dispatcher.close();
  });

  it("lets every other request through untouched", async () => {
    bindToRouter();
    const res = await fetch(`${provider.origin}/v1/messages`, { headers: { "x-api-key": OTHER_KEY } });
    expect(res.status).toBe(200);
    expect(provider.hits).toEqual(["GET /v1/messages"]);
  });
});
