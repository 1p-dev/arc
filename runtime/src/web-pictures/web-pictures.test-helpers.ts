/**
 * A fake picture host for the picture store's tests: a real HTTP server on
 * loopback, reached through the REAL network guard (`createGuardedPictureFetcher`)
 * with two seams only. The name lookup answers a public address for every
 * name except those the test calls private, so the guard's private-address
 * refusal runs for real; and the transport sends the guarded request to the
 * local server instead of the internet, keeping its path, query and headers.
 */

import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { LookupFn } from "../infra/net/ssrf.js";
import { encodePngRgba } from "../media/png-encode.js";
import { createGuardedPictureFetcher, type PictureFetcher, type WebPicturesDeps } from "./store.js";

/** The real fetch, taken before any test swaps the global for a mock of the page it fetches. */
const nativeFetch = globalThis.fetch.bind(globalThis);

export type UpstreamReply = {
  status?: number;
  headers?: Record<string, string>;
  body?: Buffer | string;
  /** Stream this many bytes with no content-length. */
  streamBytes?: number;
  /** Answer after this long. */
  delayMs?: number;
};

export type Upstream = {
  port: number;
  /** Every request as the server saw it: path with query, and the headers. */
  hits: Array<{ host: string; path: string; headers: http.IncomingHttpHeaders }>;
  /** The most requests the server was answering at once. */
  peak: () => number;
  close: () => Promise<void>;
};

/** A real PNG of the given size, encoded without native code. */
export function png(width: number, height: number): Buffer {
  return encodePngRgba(Buffer.alloc(width * height * 4, 0x7f), width, height);
}

/** The header of a JPEG of the given size: enough for the sniff and the size, the rest is not decoded. */
export function jpeg(width: number, height: number): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0, 0, 1, 0, 1, 0, 0]);
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 3]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.alloc(15, 0x11), Buffer.from([0xff, 0xd9])]);
}

export const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

/** Serve `routes` (by path, query ignored) on loopback; anything else answers 404. */
export async function startUpstream(routes: Record<string, UpstreamReply>): Promise<Upstream> {
  const hits: Upstream["hits"] = [];
  let active = 0;
  let peak = 0;
  const server = http.createServer(async (req, res) => {
    const url = req.url ?? "/";
    hits.push({ host: String(req.headers["x-original-host"] ?? ""), path: url, headers: req.headers });
    active += 1;
    peak = Math.max(peak, active);
    res.on("close", () => {
      active -= 1;
    });
    const reply = routes[url.split("?")[0] ?? "/"];
    if (reply?.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
    }
    if (!reply) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("missing");
      return;
    }
    if (reply.streamBytes) {
      res.writeHead(reply.status ?? 200, { "Content-Type": "image/png", ...reply.headers });
      const chunk = Buffer.alloc(64 * 1024, 0x42);
      let sent = 0;
      const pump = () => {
        while (sent < (reply.streamBytes ?? 0)) {
          sent += chunk.length;
          if (!res.write(chunk)) {
            res.once("drain", pump);
            return;
          }
        }
        res.end();
      };
      res.on("error", () => undefined);
      pump();
      return;
    }
    const body = typeof reply.body === "string" ? Buffer.from(reply.body) : (reply.body ?? Buffer.alloc(0));
    res.writeHead(reply.status ?? 200, { "Content-Length": String(body.length), ...reply.headers });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    hits,
    peak: () => peak,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** A lookup that answers a public address, or a private one for the names given. */
export function fakeLookup(privateHosts: Record<string, string> = {}): LookupFn {
  return (async (hostname: string) => [
    { address: privateHosts[hostname] ?? "93.184.216.34", family: privateHosts[hostname]?.includes(":") ? 6 : 4 },
  ]) as unknown as LookupFn;
}

/**
 * The real guarded fetcher, its requests delivered to `upstream` over plain
 * HTTP on loopback, the original host carried in a header the server records.
 */
export function upstreamFetcher(upstream: Upstream, privateHosts: Record<string, string> = {}): PictureFetcher {
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = new URL(input instanceof Request ? input.url : input);
    const headers = new Headers(init?.headers);
    headers.set("x-original-host", target.host);
    const { dispatcher: _dispatcher, ...rest } = (init ?? {}) as RequestInit & { dispatcher?: unknown };
    return nativeFetch(`http://127.0.0.1:${upstream.port}${target.pathname}${target.search}`, { ...rest, headers });
  }) as typeof fetch;
  return createGuardedPictureFetcher({ fetchImpl, lookupFn: fakeLookup(privateHosts), pinDns: false });
}

export const TEST_ORIGIN = "https://player-one.example.org";

const madeDirs: string[] = [];

/** Remove every picture folder `storeDeps` made. */
export function removeStoreDirs(): void {
  for (const dir of madeDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** A fresh picture folder and the deps that point the store at it and at `upstream`. */
export function storeDeps(
  upstream: Upstream,
  overrides: Partial<WebPicturesDeps> & { privateHosts?: Record<string, string> } = {},
): WebPicturesDeps & { dirPath: string } {
  const dirPath = fs.mkdtempSync(path.join(os.tmpdir(), "web-pictures-"));
  madeDirs.push(dirPath);
  const { privateHosts, ...rest } = overrides;
  return {
    origin: () => TEST_ORIGIN,
    dir: () => dirPath,
    fetchPicture: upstreamFetcher(upstream, privateHosts),
    now: () => Date.now(),
    dirPath,
    ...rest,
  };
}
