/**
 * The seat listener: where a coding harness the gateway runs on this machine as an ACP session calls the model
 * endpoint with its session's seat key (`seat-keys/harness-session.ts`, the base URL that key is handed with). Never
 * the gateway's main port.
 *
 * Why its own listener. A harness is a process on this machine, so everything it sends arrives from 127.0.0.1 with a
 * loopback Host; on the main port it would look like a local client: full access under auth mode `none`, a forged
 * user under `trusted-proxy`, no rate limit on guesses, silent local pairing, local-admin routes. Marking sockets on
 * the main handler would leave every one of its stages to honour the mark. This listener instead reaches nothing but
 * the LLM endpoint's handler (`protocol-proxy-http.ts`, its auth and its routes, shared), so nothing else is
 * reachable by construction:
 *
 * - **Only the model routes a seat key opens** (`PROTOCOL_PROXY_ENDPOINTS`); any other path is 404, a WebSocket
 *   upgrade or CONNECT is answered 404 and closed, and with the endpoint switched off (`gateway.http.endpoints.proxy
 *   .enabled: false`) everything is 404.
 * - **Only a harness session's seat key its gate passes.** The endpoint handler never accepts the gateway's own
 *   credential, and here it is told in code to serve those keys alone (`acceptApiKey`): no key, the gateway token, a
 *   password, an ordinary API key and a machine seat key an older build made are 401, whatever the gateway's auth
 *   mode.
 * - **Nothing is local, trusted or exempt.** No trusted proxies, no real-IP fallback, its own rate limiter with the
 *   loopback exemption off, and every forwarding and identity header removed before the handler reads the request.
 *   Another process on this machine can therefore spend the shared failure budget and lock the listener out for a
 *   while; it cannot guess a key.
 * - **127.0.0.1 only, plain http, a port the OS picks,** in the gateway process. It opens lazily, on the first
 *   harness session key made, and stays open for the life of the process; the main bind (loopback, lan, tailnet,
 *   custom) and TLS on the main port do not matter to it. A key is made only in the gateway process
 *   (`isGatewayProcess`), where the listener lives.
 * - **Bounded:** at most `SEAT_LISTENER_LIMITS.maxConnections` connections, short header and request timeouts, and
 *   an `error` handler that logs, so one process cannot use up this process's file descriptors or crash it.
 */

import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isHarnessSessionSeat } from "../seat-keys/harness-session-seat.js";
import { readSeatKeyRow } from "../seat-keys/store.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { createAuthRateLimiter, type AuthRateLimiter } from "./auth-rate-limit.js";
import { sendJson } from "./http-common.js";
import { PROTOCOL_PROXY_ENDPOINTS } from "./protocol-proxy-endpoints.js";
import type { ProtocolProxyHttpOptions } from "./protocol-proxy-http.js";

const log = createSubsystemLogger("gateway/seat-listener");

export const SEAT_LISTENER_HOST = "127.0.0.1";

/** Headers that name a client, a proxy or a user: never read through the seat listener. */
const IDENTITY_HEADER_PATTERN = /^(x-forwarded-|x-real-ip$|forwarded$|tailscale-|x-original-forwarded-)/;

export type ProxyHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  opts: ProtocolProxyHttpOptions,
) => Promise<boolean>;

export type SeatListenerDeps = {
  loadConfig: () => PlayerOneConfig;
  rateLimiter: AuthRateLimiter;
  handleProxy: ProxyHandler;
  /** Whether an authenticated API key is a seat key. */
  isSeatKey: (apiKeyId: string) => boolean;
};

/** Whether `pathname` is under one of the endpoint's surfaces, the only paths served here. */
export function isSeatListenerPath(pathname: string): boolean {
  // path-comparison-allow: a URL route prefix on the seat listener, not a file path
  return PROTOCOL_PROXY_ENDPOINTS.some((endpoint) => pathname.startsWith(`${endpoint.basePath}/`));
}

/** Remove every forwarding and identity header, the trusted-proxy user header and its required headers included. */
export function stripIdentityHeaders(req: IncomingMessage, cfg: PlayerOneConfig): void {
  const trustedProxy = cfg.gateway?.auth?.trustedProxy;
  const named = new Set(
    [trustedProxy?.userHeader, ...(trustedProxy?.requiredHeaders ?? [])]
      .filter((name): name is string => typeof name === "string" && name.trim() !== "")
      .map((name) => name.trim().toLowerCase()),
  );
  for (const name of Object.keys(req.headers)) {
    if (IDENTITY_HEADER_PATTERN.test(name) || named.has(name)) {
      delete req.headers[name];
    }
  }
}

function notFound(res: ServerResponse): void {
  sendJson(res, 404, { error: { message: "Not found.", type: "not_found_error" } });
}

/** The request handler, with its effects in `deps`. */
export function createSeatListenerHandler(deps: SeatListenerDeps) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const cfg = deps.loadConfig();
      stripIdentityHeaders(req, cfg);
      const proxy = cfg.gateway?.http?.endpoints?.proxy;
      const pathname = new URL(req.url ?? "/", "http://seat-listener").pathname;
      if (proxy?.enabled === false || !isSeatListenerPath(pathname)) {
        notFound(res);
        return;
      }
      const handled = await deps.handleProxy(req, res, {
        config: proxy,
        cfg,
        trustedProxies: [],
        allowRealIpFallback: false,
        rateLimiter: deps.rateLimiter,
        acceptApiKey: deps.isSeatKey, // secret-scan-ok: a predicate over key ids, not a key
      });
      if (!handled) {
        notFound(res);
      }
    } catch (error) {
      log.warn(`evt=seat-listener-error error=${error instanceof Error ? error.name : "unknown"}`);
      if (!res.headersSent) {
        sendJson(res, 500, { error: { message: "Internal error.", type: "api_error" } });
      } else {
        res.destroy();
      }
    }
  };
}

const REFUSED_UPGRADE = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

/**
 * Bounds on what one process on this machine can hold open on the listener,
 * so it cannot use up this process's file descriptors (the main port, the
 * outbound model calls and the databases share them). The timeouts are for
 * receiving a request; a streamed answer is not cut by them.
 */
export const SEAT_LISTENER_LIMITS = {
  maxConnections: 64,
  headersTimeoutMs: 10_000,
  requestTimeoutMs: 60_000,
  keepAliveTimeoutMs: 5_000,
} as const;

/** A server on 127.0.0.1 with a port the OS picks, that refuses upgrades and CONNECT. */
export async function listenSeatListener(deps: SeatListenerDeps): Promise<http.Server> {
  const server = http.createServer(
    {
      headersTimeout: SEAT_LISTENER_LIMITS.headersTimeoutMs,
      requestTimeout: SEAT_LISTENER_LIMITS.requestTimeoutMs,
      keepAliveTimeout: SEAT_LISTENER_LIMITS.keepAliveTimeoutMs,
    },
    createSeatListenerHandler(deps),
  );
  const refuse = (_req: IncomingMessage, socket: import("node:stream").Duplex) => {
    socket.end(REFUSED_UPGRADE);
  };
  server.on("upgrade", refuse);
  server.on("connect", refuse);
  server.on("clientError", (_error, socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: SEAT_LISTENER_HOST, port: 0 }, () => {
      server.off("error", reject);
      resolve();
    });
  });
  // Past the cap a new connection is closed at once; an accept error (EMFILE) is logged, never thrown.
  server.maxConnections = SEAT_LISTENER_LIMITS.maxConnections;
  server.on("error", (error: NodeJS.ErrnoException) => {
    log.warn(`evt=seat-listener-error code=${error.code ?? error.name}`);
  });
  return server;
}

/** What the listener is built with in the gateway: the one set the tests run too. */
export async function seatListenerDeps(): Promise<SeatListenerDeps> {
  // The endpoint handler and its transports load here, on first use, not with every importer of this module.
  const { handleProtocolProxyHttpRequest } = await import("./protocol-proxy-http.js");
  return {
    loadConfig,
    rateLimiter: createAuthRateLimiter({ exemptLoopback: false }),
    handleProxy: handleProtocolProxyHttpRequest,
    // A harness session's key only: a machine seat key an older build made is refused here as well as at the gate.
    isSeatKey: (apiKeyId) => {
      const seat = readSeatKeyRow(apiKeyId);
      return seat !== undefined && isHarnessSessionSeat(seat);
    },
  };
}

type ListenerSlot = { opening?: Promise<{ server: http.Server; port: number }> };

const slot = resolveGlobalSingleton<ListenerSlot>(Symbol.for("player-one.gateway.seat-listener"), () => ({}));

/**
 * The seat listener's port, opening it on first use. A failure to open is
 * thrown and the next call tries again.
 */
export async function ensureSeatListener(): Promise<number> {
  slot.opening ??= (async () => {
    const server = await listenSeatListener(await seatListenerDeps());
    server.unref();
    const port = (server.address() as AddressInfo).port;
    log.info(`evt=seat-listener-open host=${SEAT_LISTENER_HOST} port=${port}`);
    return { server, port };
  })();
  // Every caller, concurrent ones included, waits on the one opening.
  try {
    return (await slot.opening).port;
  } catch (error) {
    slot.opening = undefined;
    throw error;
  }
}

/** Test seam: the address the process's listener is bound to, or undefined before it opens. */
export async function seatListenerAddressForTests(): Promise<AddressInfo | undefined> {
  const opened = await slot.opening?.catch(() => undefined);
  return opened ? (opened.server.address() as AddressInfo) : undefined;
}

/** Test seam: close the listener this process opened. */
export async function closeSeatListenerForTests(): Promise<void> {
  const opening = slot.opening;
  slot.opening = undefined;
  if (!opening) {
    return;
  }
  const { server } = await opening.catch(() => ({ server: undefined }));
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
}
