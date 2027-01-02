import {
  createServer,
  IncomingMessage,
  request as httpRequest,
  ServerResponse,
  type IncomingHttpHeaders,
  type Server,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { Duplex } from "node:stream";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderRecord } from "../../agents/providers/store.js";
import { sha256Hex } from "./bootstrap-html.js";
import { createRouterPanelHttpHandler, ROUTER_PANEL_CSP } from "./proxy.js";
import { mintRouterSigninCode, redeemRouterSigninCode, resetRouterSigninForTests } from "./signin.js";

const REAL_MANAGEMENT_KEY = "real-mgmt-secret-compression-fixture"; // secret-scan-ok -- unit test fixture
const VAULT_ITEM_ID = "vault-mgmt-key-compress";
const UPSTREAM_ROOT = "http://127.0.0.1:8317";

function buildLargePanelHtml(statements: number): string {
  const parts: string[] = [
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>CLIProxy Panel — Loading…</title></head><body><main id="app">Loading…</main><script type="module">',
  ];
  let seed = 123456789;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed;
  };
  for (let i = 0; i < statements; i += 1) {
    parts.push(`const row_${i} = { key: "k_${nextRand().toString(36)}", label: "Router panel item — ${i}" };\n`);
  }
  parts.push("window.__loaded = true;</script></body></html>");
  return parts.join("");
}

function makeProvider(pinnedSha256: string): ProviderRecord {
  return {
    id: "cliproxy",
    type: "cliproxy",
    baseUrl: `${UPSTREAM_ROOT}/v1`,
    enabled: true,
    discovery: true,
    position: 0,
    meta: { routerPanel: { managementKeyVaultItemId: VAULT_ITEM_ID, pinnedSha256 } },
  };
}

function mintSessionCookie(): { cookie: string; csrfToken: string } {
  const binding = {
    instanceId: "cliproxy",
    managementKeyVaultItemId: VAULT_ITEM_ID,
    upstreamRoot: UPSTREAM_ROOT,
  };
  const { code } = mintRouterSigninCode(binding);
  const redeemed = redeemRouterSigninCode(code, binding);
  if (!redeemed) {
    throw new Error("expected redeemed router panel session");
  }
  return {
    cookie: `p1_router_ui=${redeemed.sessionToken}`,
    csrfToken: redeemed.csrfToken,
  };
}

function rawGet(
  port: number,
  urlPath: string,
  headers: Record<string, string>,
): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: "GET",
        path: urlPath,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function startProxyServer(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  onHandlerPromise?: (promise: Promise<void>) => void,
): Promise<{ server: Server; port: number; origin: string }> {
  const server = createServer((req, res) => {
    const promise = handler(req, res);
    onHandlerPromise?.(promise);
    void promise;
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, port, origin: `http://127.0.0.1:${port}` };
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

afterEach(() => {
  resetRouterSigninForTests();
});

describe("router-panel management HTML response compression", () => {
  it("compresses with brotli or gzip when accepted, sends identity otherwise, keeps byte-for-byte parity, and preserves caching, length, and security headers", async () => {
    const panelHtml = buildLargePanelHtml(2_500);
    const panelSha256 = sha256Hex(Buffer.from(panelHtml, "utf8"));
    let proxyOrigin = "";
    const handler = createRouterPanelHttpHandler({
      resolveRouterOrigin: () => proxyOrigin,
      getProvider: (id) => (id === "cliproxy" ? makeProvider(panelSha256) : undefined),
      readManagementKey: async () => ({ ok: true, secret: REAL_MANAGEMENT_KEY }), // secret-scan-ok -- fixture
      fetchImpl: async () =>
        new Response(panelHtml, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
    });
    const started = await startProxyServer(handler);
    proxyOrigin = started.origin;
    try {
      const { cookie, csrfToken } = mintSessionCookie();
      const baseHeaders = { Cookie: cookie, "Sec-Fetch-Site": "same-origin" };

      const plain = await rawGet(started.port, "/__router__/cliproxy/", baseHeaders);
      expect(plain.status).toBe(200);
      expect(plain.headers["content-encoding"]).toBeUndefined();
      expect(plain.headers.vary).toBe("Accept-Encoding");
      expect(plain.headers["cache-control"]).toBe("no-store");
      expect(plain.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(plain.headers["content-length"]).toBe(String(plain.body.byteLength));
      expect(plain.headers["content-security-policy"]).toBe(ROUTER_PANEL_CSP);
      expect(plain.headers["x-frame-options"]).toBe("DENY");
      expect(plain.headers["x-content-type-options"]).toBe("nosniff");
      expect(plain.headers["referrer-policy"]).toBe("no-referrer");
      const plainText = plain.body.toString("utf8");
      expect(plain.body.byteLength).toBeGreaterThan(plainText.length);
      expect(plainText).toContain("cli-proxy-auth");
      expect(plainText).toContain(csrfToken);
      expect(plainText).not.toContain(REAL_MANAGEMENT_KEY);

      for (const refused of ["identity", "br;q=0, gzip;q=0", "*;q=0"]) {
        const res = await rawGet(started.port, "/__router__/cliproxy/", {
          ...baseHeaders,
          "Accept-Encoding": refused,
        });
        expect(res.status, refused).toBe(200);
        expect(res.headers["content-encoding"], refused).toBeUndefined();
        expect(res.headers.vary, refused).toBe("Accept-Encoding");
        expect(res.headers["content-length"], refused).toBe(String(plain.body.byteLength));
        expect(Buffer.compare(res.body, plain.body), refused).toBe(0);
      }

      const brRes = await rawGet(started.port, "/__router__/cliproxy/", {
        ...baseHeaders,
        "Accept-Encoding": "gzip, deflate, br, zstd",
      });
      expect(brRes.status).toBe(200);
      expect(brRes.headers["content-encoding"]).toBe("br");
      expect(brRes.headers.vary).toBe("Accept-Encoding");
      expect(brRes.headers["cache-control"]).toBe("no-store");
      expect(brRes.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(brRes.headers["content-length"]).toBeUndefined();
      expect(brRes.headers["transfer-encoding"]).toBe("chunked");
      expect(brRes.headers["content-security-policy"]).toBe(ROUTER_PANEL_CSP);
      expect(brRes.headers["x-frame-options"]).toBe("DENY");
      expect(brRes.headers["x-content-type-options"]).toBe("nosniff");
      expect(brRes.headers["referrer-policy"]).toBe("no-referrer");
      expect(brRes.body.byteLength).toBeLessThan(plain.body.byteLength);
      expect(Buffer.compare(brotliDecompressSync(brRes.body), plain.body)).toBe(0);

      for (const acceptGzip of ["br;q=0, gzip", "gzip"]) {
        const gzRes = await rawGet(started.port, "/__router__/cliproxy/management.html", {
          ...baseHeaders,
          "Accept-Encoding": acceptGzip,
        });
        expect(gzRes.status, acceptGzip).toBe(200);
        expect(gzRes.headers["content-encoding"], acceptGzip).toBe("gzip");
        expect(gzRes.headers.vary, acceptGzip).toBe("Accept-Encoding");
        expect(gzRes.headers["cache-control"], acceptGzip).toBe("no-store");
        expect(gzRes.headers["content-length"], acceptGzip).toBeUndefined();
        expect(gzRes.headers["transfer-encoding"], acceptGzip).toBe("chunked");
        expect(gzRes.headers["content-security-policy"], acceptGzip).toBe(ROUTER_PANEL_CSP);
        expect(gzRes.headers["x-frame-options"], acceptGzip).toBe("DENY");
        expect(gzRes.body.byteLength, acceptGzip).toBeLessThan(plain.body.byteLength);
        expect(Buffer.compare(gunzipSync(gzRes.body), plain.body), acceptGzip).toBe(0);
      }
    } finally {
      await closeServer(started.server);
    }
  });

  it("compresses off the main thread so the event loop keeps ticking during packing", async () => {
    const panelHtml = buildLargePanelHtml(12_000);
    const panelBytes = Buffer.from(panelHtml, "utf8");
    const panelSha256 = sha256Hex(panelBytes);
    let proxyOrigin = "";
    const loopState = { pumping: false, ticks: 0 };

    const startPump = () => {
      loopState.pumping = true;
      const tick = () => {
        if (!loopState.pumping) {
          return;
        }
        loopState.ticks += 1;
        setImmediate(tick);
      };
      setImmediate(tick);
    };

    const handler = createRouterPanelHttpHandler({
      resolveRouterOrigin: () => proxyOrigin,
      getProvider: (id) => (id === "cliproxy" ? makeProvider(panelSha256) : undefined),
      readManagementKey: async () => ({ ok: true, secret: REAL_MANAGEMENT_KEY }), // secret-scan-ok -- fixture
      fetchImpl: async () => {
        let sent = false;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(new Uint8Array(panelBytes));
              return;
            }
            // Start measuring right as the upstream body read finishes so synchronous
            // compression would resolve the handler before any setImmediate can fire.
            startPump();
            controller.close();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      },
    });

    const handlerQueue: Promise<void>[] = [];
    const started = await startProxyServer(handler, (promise) => {
      handlerQueue.push(
        promise.finally(() => {
          loopState.pumping = false;
        }),
      );
    });
    proxyOrigin = started.origin;
    try {
      const { cookie } = mintSessionCookie();
      for (const encoding of ["br", "gzip"] as const) {
        loopState.ticks = 0;
        const res = await rawGet(started.port, "/__router__/cliproxy/", {
          Cookie: cookie,
          "Sec-Fetch-Site": "same-origin",
          "Accept-Encoding": encoding,
        });
        const handlerPromise = handlerQueue.shift();
        if (!handlerPromise) {
          throw new Error("expected handler promise");
        }
        await handlerPromise;
        expect(res.status, encoding).toBe(200);
        expect(res.headers["content-encoding"], encoding).toBe(encoding);
        expect(loopState.ticks, encoding).toBeGreaterThan(0);
        const unpacked = (encoding === "br" ? brotliDecompressSync(res.body) : gunzipSync(res.body)).toString("utf8");
        expect(unpacked, encoding).toContain("cli-proxy-auth");
        expect(unpacked, encoding).toContain("window.__loaded = true;");
      }
    } finally {
      loopState.pumping = false;
      await closeServer(started.server);
    }
  });

  it("stops compressing and cleans up cleanly when a client disconnects mid-response for both brotli and gzip", async () => {
    const panelHtml = buildLargePanelHtml(20_000);
    const panelBytes = Buffer.from(panelHtml, "utf8");
    const panelSha256 = sha256Hex(panelBytes);
    const routerOrigin = "http://router.test";
    const handler = createRouterPanelHttpHandler({
      resolveRouterOrigin: () => routerOrigin,
      getProvider: (id) => (id === "cliproxy" ? makeProvider(panelSha256) : undefined),
      readManagementKey: async () => ({ ok: true, secret: REAL_MANAGEMENT_KEY }), // secret-scan-ok -- fixture
      fetchImpl: async () =>
        new Response(panelHtml, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
    });

    const { cookie } = mintSessionCookie();
    for (const encoding of ["br", "gzip"] as const) {
      const state = {
        writes: 0,
        bytesWritten: 0,
        aborted: false,
        writesAfterAbort: 0,
      };
      const socket = new Duplex({
        read() {},
        write(chunk: unknown, _enc, callback) {
          const byteLen =
            typeof chunk === "string" ? Buffer.byteLength(chunk) : Buffer.isBuffer(chunk) ? chunk.byteLength : 0;
          state.writes += 1;
          state.bytesWritten += byteLen;
          if (state.aborted) {
            state.writesAfterAbort += 1;
            callback();
            return;
          }
          // After the headers and first compressed chunk are written, drop the client socket.
          if (state.writes === 2) {
            state.aborted = true;
            socket.destroy();
            callback();
            return;
          }
          callback();
        },
      });
      const req = new IncomingMessage(socket as unknown as Socket);
      req.method = "GET";
      req.url = "/__router__/cliproxy/";
      req.headers = {
        cookie,
        "sec-fetch-site": "same-origin",
        "accept-encoding": encoding,
      };
      const res = new ServerResponse(req);
      res.assignSocket(socket as unknown as Socket);

      await handler(req, res);
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(state.aborted, encoding).toBe(true);
      expect(state.writesAfterAbort, encoding).toBe(0);
      expect(state.bytesWritten, encoding).toBeLessThan(panelBytes.byteLength / 20);
      expect(res.writableFinished, encoding).toBe(false);
      expect(res.destroyed || res.closed, encoding).toBe(true);
    }
  });

  it("handles a client disconnect before HTML is ready without writing and leaves the server healthy", async () => {
    const panelHtml = buildLargePanelHtml(1_000);
    const panelSha256 = sha256Hex(Buffer.from(panelHtml, "utf8"));
    let proxyOrigin = "";
    const gates: {
      holdFirst: boolean;
      upstreamStarted: (() => void) | null;
      releaseUpstream: (() => void) | null;
      resClosed: (() => void) | null;
      handler: Promise<void> | null;
      firstRes: ServerResponse | null;
    } = {
      holdFirst: true,
      upstreamStarted: null,
      releaseUpstream: null,
      resClosed: null,
      handler: null,
      firstRes: null,
    };
    const upstreamStarted = new Promise<void>((resolve) => {
      gates.upstreamStarted = resolve;
    });
    const resClosed = new Promise<void>((resolve) => {
      gates.resClosed = resolve;
    });

    const handler = createRouterPanelHttpHandler({
      resolveRouterOrigin: () => proxyOrigin,
      getProvider: (id) => (id === "cliproxy" ? makeProvider(panelSha256) : undefined),
      readManagementKey: async () => ({ ok: true, secret: REAL_MANAGEMENT_KEY }), // secret-scan-ok -- fixture
      fetchImpl: async () => {
        if (gates.holdFirst) {
          gates.holdFirst = false;
          gates.upstreamStarted?.();
          await new Promise<void>((resolve) => {
            gates.releaseUpstream = resolve;
          });
        }
        return new Response(panelHtml, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      },
    });

    const server = createServer((req, res) => {
      if (!gates.firstRes) {
        gates.firstRes = res;
        res.once("close", () => gates.resClosed?.());
      }
      gates.handler = handler(req, res);
      void gates.handler;
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    proxyOrigin = `http://127.0.0.1:${port}`;
    try {
      const { cookie } = mintSessionCookie();
      const req = httpRequest({
        host: "127.0.0.1",
        port,
        method: "GET",
        path: "/__router__/cliproxy/",
        headers: {
          Cookie: cookie,
          "Sec-Fetch-Site": "same-origin",
          "Accept-Encoding": "br, gzip",
        },
      });
      req.on("error", () => {});
      req.end();

      await upstreamStarted;
      req.destroy();
      await resClosed;
      gates.releaseUpstream?.();
      if (!gates.handler) {
        throw new Error("expected handler promise");
      }
      await gates.handler;
      expect(gates.firstRes?.headersSent).toBe(false);

      const followUp = await rawGet(port, "/__router__/cliproxy/", {
        Cookie: cookie,
        "Sec-Fetch-Site": "same-origin",
        "Accept-Encoding": "br, gzip",
      });
      expect(followUp.status).toBe(200);
      expect(followUp.headers["content-encoding"]).toBe("br");
      expect(brotliDecompressSync(followUp.body).toString("utf8")).toContain("window.__loaded = true;");
    } finally {
      await closeServer(server);
    }
  });
});
