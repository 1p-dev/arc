import { randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { MAX_PAYLOAD_BYTES } from "../../gateway/server-constants.js";
import { rawDataToString } from "../../infra/ws.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  type CdpClientFrame,
  type CdpRelayAttachResult,
  type CdpServerFrame,
  parseCdpRelayAttachResult,
} from "./contract.js";
import {
  answerBrowserLevelFrame,
  attachedToTargetFrame,
  CDP_SERVER_ERROR,
  type CdpShimState,
  detachedFromTargetFrame,
  rewriteFrameForAttachment,
} from "./shims.js";

const log = createSubsystemLogger("browser").child("cdp-relay");

/**
 * What the relay needs from the node, and nothing more.
 *
 * `browser.cdp` reaches a node through `node.invoke`, but this file never says
 * so: the seam is three calls, so the endpoint can be driven by a fake node in
 * a test without a gateway, and the gateway wiring lives in `registry.ts`.
 */
export type CdpRelayTransport = {
  /** What is on the other end, for logs and refusals ("Brave on Windows"). */
  readonly label: string;
  attach(params: { tabId?: number; chat?: string }): Promise<CdpRelayAttachResult>;
  send(message: CdpClientFrame): Promise<CdpServerFrame>;
  detach(): Promise<void>;
};

/**
 * An error the node answered with, carrying its own code.
 *
 * A refusal from the extension's consent, never-capture or access gates is a
 * `SIDEKICK_` code, and it is surfaced as itself: the caller gets the code and the
 * node's own sentence rather than "CDP attach failed".
 */
export class CdpRelayNodeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "CdpRelayNodeError";
    this.code = code;
  }
}

/** A `SIDEKICK_` code is the extension refusing, not the protocol failing. */
export function isSidekickRefusalCode(code: string | undefined): boolean {
  return typeof code === "string" && code.startsWith("SIDEKICK_");
}

/**
 * The biggest CDP command the relay will hand to a node.
 *
 * The frame is JSON-encoded into `node.invoke`'s `paramsJSON` and that string
 * is embedded in the gateway frame, so every quote in it is escaped a second
 * time: a command near the socket's own ceiling arrives over it and the `ws`
 * receiver closes the node's connection with 1009, which loses the whole
 * browser rather than one command. Half the ceiling leaves room for the worst
 * case of that re-encoding. Commands are small in practice -- the big payloads
 * travel the other way -- so this refuses nothing real.
 */
export const CDP_RELAY_MAX_COMMAND_BYTES = Math.floor(MAX_PAYLOAD_BYTES / 2);

export const CDP_RELAY_ATTACH_TIMEOUT_MS = 60_000;
export const CDP_RELAY_COMMAND_TIMEOUT_MS = 30_000;
export const CDP_RELAY_DETACH_TIMEOUT_MS = 10_000;

export type CdpRelayEndpoint = {
  /** What Playwright dials. `/json/version` under it names the socket below. */
  readonly cdpUrl: string;
  readonly wsUrl: string;
  readonly targetId: string;
  /**
   * The person's tab this attachment was asked for, in the browser's own tab
   * ids (the `targetId` the extension's tab list hands out, written as a
   * number). Undefined when the node picked the tab.
   *
   * Two namespaces meet here: the extension names a tab by its tab id, and the
   * protocol by `targetId` above. A request that names the person's tab is
   * only this attachment's when the two agree, which is what this records.
   */
  readonly tabId?: number;
  readonly sessionId: string;
  readonly browser: CdpRelayAttachResult["browser"];
  /**
   * How this endpoint must be dialled.
   *
   * `noDefaults` is Playwright's own flag for connecting to a browser it does
   * not own, and it is what stops `CRBrowserContext.initialize` sending
   * `Browser.setDownloadBehavior` at connect -- the one command at connect that
   * the relay cannot answer truthfully (see `shims.ts`). It is returned with
   * the URL rather than written down somewhere, so a caller cannot dial the
   * relay without it.
   */
  readonly playwrightConnectOptions: { noDefaults: true };
  /** One `sidekick.cdp.event` frame, written out in the order it arrived. */
  deliverEvent(frame: CdpServerFrame): void;
  /** End it, detaching the browser. Safe to call twice. */
  close(reason: string): Promise<void>;
  /** End it without detaching: the node is already gone. */
  fail(reason: string): Promise<void>;
  onClosed(listener: (reason: string) => void): void;
  readonly closed: boolean;
  readonly closedReason: string | null;
  /** Whether a CDP client is connected to the socket right now. */
  readonly clientConnected: boolean;
  /**
   * Commands the browser has answered without an error. A call that fails with this unchanged since it began
   * got nowhere: nothing it sent ran, so it is safe to run again (`reattach.ts`).
   */
  readonly repliesDelivered: number;
};

export type StartCdpRelayEndpointOptions = {
  transport: CdpRelayTransport;
  /** Which tab to attach, when the caller knows. The node picks when absent. */
  tabId?: number;
  /** Which chat is asking, as the token the node is told (`sidekickChatToken`).
   *  It is how the node picks: the tab that chat was last in, else the tab in
   *  front of the person, rather than whatever tab another chat had. */
  chat?: string;
  host?: string;
  attachTimeoutMs?: number;
};

function loopbackHostnames(): ReadonlySet<string> {
  return new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
}

function hostHeaderIsLoopback(hostHeader: string | undefined): boolean {
  if (!hostHeader) {
    return false;
  }
  // `new URL` gives the same hostname parsing the rest of the runtime uses, and
  // strips the port and any IPv6 brackets for us.
  try {
    return loopbackHostnames().has(new URL(`http://${hostHeader}`).hostname);
  } catch {
    return false;
  }
}

function frameSizeBytes(raw: string): number {
  return Buffer.byteLength(raw, "utf8");
}

/**
 * One CDP client's connection, and the commands it is still waiting on.
 *
 * A command's id means something only on the socket it came in on, because
 * Playwright numbers each connection's commands from 1. So an answer goes back
 * on the connection that asked, or nowhere. A client that dials again after a
 * failed connect must never be handed the answer to a command its last
 * connection sent: Playwright cannot match it and `CRSession._onMessage`
 * throws "Assertion error" as an unhandled rejection, or it matches a command
 * of its own with the same id and resolves that with the wrong answer.
 */
type CdpRelayClient = {
  readonly socket: WebSocket;
  /** Id to the session its answer goes back under. */
  readonly outstanding: Map<number, string | undefined>;
  /** Another client was connected to this attachment before it. */
  readonly followsAnother: boolean;
};

/**
 * The CDP endpoint the runtime serves for one attached browser.
 *
 * Attaching happens BEFORE the socket exists, on purpose. Attaching is what
 * puts Chrome's debugging banner up and what passes the extension's consent,
 * never-capture and access gates, so a refusal has to reach whoever asked for
 * the browser -- as its own `SIDEKICK_` code -- and not arrive later as a socket
 * that closes for no stated reason. It also means `/json/version` can answer
 * with the browser's real identity, because by then the relay has it.
 */
export async function startCdpRelayEndpoint(opts: StartCdpRelayEndpointOptions): Promise<CdpRelayEndpoint> {
  const { transport } = opts;
  const attachRaw = await transport.attach({
    ...(opts.tabId === undefined ? {} : { tabId: opts.tabId }),
    ...(opts.chat ? { chat: opts.chat } : {}),
  });
  const attach = parseCdpRelayAttachResult(attachRaw);

  const token = randomBytes(16).toString("hex");
  const browserTargetId = `player-one-relay-${randomUUID()}`;
  const shimState: CdpShimState = {
    attach,
    browserTargetId,
    browserContextId: `player-one-relay-context-${randomUUID()}`,
    announced: false,
  };

  let client: CdpRelayClient | null = null;
  let hadClient = false;
  let closed = false;
  let closedReason: string | null = null;
  let repliesDelivered = 0;
  const closedListeners: Array<(reason: string) => void> = [];

  const server = http.createServer();
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_PAYLOAD_BYTES,
    // CDP frames are large JSON and the hop is loopback, so compressing them
    // costs CPU on both ends and saves nothing. Chrome's own endpoint does not
    // offer it either.
    perMessageDeflate: false,
  });

  const basePath = `/${token}`;
  const wsPath = `${basePath}/devtools/browser/${browserTargetId}`;

  /** Write to that connection, and to nothing once it has gone. */
  const writeTo = (to: CdpRelayClient | null, frame: CdpServerFrame): void => {
    const socket = to?.socket;
    if (!socket || socket.readyState !== socket.OPEN) {
      return;
    }
    try {
      socket.send(JSON.stringify(frame));
    } catch (err) {
      log.warn(`evt=cdp-relay.write_failed node=${transport.label} error=${String(err)}`);
    }
  };

  /** An event or announcement, which is for whoever is connected now. */
  const writeFrame = (frame: CdpServerFrame): void => {
    writeTo(client, frame);
  };

  const writeError = (
    to: CdpRelayClient,
    id: number,
    sessionId: string | undefined,
    code: number,
    message: string,
  ): void => {
    writeTo(to, { id, ...(sessionId ? { sessionId } : {}), error: { code, message } });
  };

  const announceAttachedTarget = (): void => {
    shimState.announced = true;
    writeFrame(attachedToTargetFrame(shimState));
  };

  /**
   * A reply from the node, put back in Playwright's envelope.
   *
   * The result and any error are the browser's, untouched. The `id` is forced
   * back to the one Playwright used because the id is the envelope, not the
   * answer: a node that echoed a different one would strand that command's
   * promise for ever, and a reply nobody can match is worse than a wrong-looking
   * log line.
   */
  const writeReply = (to: CdpRelayClient, id: number, sessionId: string | undefined, reply: CdpServerFrame): void => {
    if (typeof reply.id === "number" && reply.id !== id) {
      log.warn(`evt=cdp-relay.reply_id_mismatch node=${transport.label} sent=${id} got=${reply.id}`);
    }
    const frame: CdpServerFrame = { ...reply, id };
    if (sessionId && frame.sessionId === undefined) {
      frame.sessionId = sessionId;
    }
    writeTo(to, frame);
  };

  const finish = async (reason: string, detach: boolean): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    closedReason = reason;

    // Settle every command the connected client is still waiting on before the
    // socket goes, so the caller reads the reason instead of waiting out its
    // own timeout. Each goes back under its session, as its reply would have:
    // Playwright routes a frame by session before id, so an error with no
    // session lands on the root session, which never sent that id, and throws.
    const stranded = client;
    if (stranded) {
      for (const [id, sessionId] of stranded.outstanding) {
        writeError(stranded, id, sessionId, CDP_SERVER_ERROR, `Sidekick browser relay closed: ${reason}`);
      }
      stranded.outstanding.clear();
    }

    // Tell Playwright the page went, so it closes it rather than holding a page
    // object over a browser that is no longer there.
    if (shimState.announced) {
      writeFrame(detachedFromTargetFrame(shimState));
    }

    const socket = client?.socket;
    client = null;
    if (socket) {
      try {
        // 1001 "going away": the far end left, which is what happened.
        socket.close(1001, reason.slice(0, 120));
      } catch {
        // already gone
      }
      // A close handshake the other end never answers would hold the socket
      // open; give it a beat and then cut it.
      setTimeout(() => socket.terminate(), 250).unref?.();
    }

    if (detach) {
      await transport.detach().catch((err) => {
        log.warn(`evt=cdp-relay.detach_failed node=${transport.label} error=${String(err)}`);
      });
    }

    wss.close();
    // `server.close` waits for every connection to end, and an upgraded socket
    // or a kept-alive HTTP one would hold it open for ever. Destroy them, or
    // the endpoint's port outlives the browser it was serving.
    const serverClosed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await serverClosed;

    log.info(`evt=cdp-relay.closed node=${transport.label} target=${attach.targetId} reason=${reason}`);
    for (const listener of closedListeners) {
      try {
        listener(reason);
      } catch (err) {
        log.warn(`evt=cdp-relay.close_listener_failed node=${transport.label} error=${String(err)}`);
      }
    }
  };

  const failFromNode = (reason: string): void => {
    void finish(reason, false);
  };

  /**
   * `Runtime.enable` on the attached tab, for a client that is not the
   * attachment's first.
   *
   * The browser lists the page's script contexts when `Runtime` goes from off
   * to on. The attachment is one session for as long as it lasts, so it is
   * still on from the client before, and turning it on again lists nothing:
   * Playwright connects and then waits for a context to run in. A browser with
   * a socket of its own gives each client a fresh session, so only the relay
   * has to do this. A protocol error to the "off" does not matter. A refusal,
   * or a browser that has gone, is the answer to the "on" as well.
   */
  const enableRuntimeAfresh = async (from: CdpRelayClient, enable: CdpClientFrame): Promise<CdpServerFrame> => {
    const { params: _params, ...addressed } = enable;
    await transport.send({ ...addressed, method: "Runtime.disable" }).catch((err: unknown) => {
      if (err instanceof CdpRelayNodeError && (isSidekickRefusalCode(err.code) || err.code === "NOT_CONNECTED")) {
        throw err;
      }
    });
    if (closed || !from.outstanding.has(enable.id)) {
      throw new Error("the client disconnected");
    }
    return await transport.send(enable);
  };

  const forwardToNode = (from: CdpRelayClient, frame: CdpClientFrame, sessionId: string | undefined): void => {
    const rewritten = rewriteFrameForAttachment(frame, shimState);
    const outbound: CdpClientFrame = {
      id: rewritten.id,
      method: rewritten.method,
      ...(rewritten.params ? { params: rewritten.params } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
    from.outstanding.set(frame.id, sessionId);
    // No await before this call: `node.invoke` writes to the node's socket as
    // it is called, so issuing invokes in the order Playwright sent them is
    // what keeps the browser seeing them in that order. Anything awaited here
    // would let two commands swap places. `enableRuntimeAfresh` sends its "off"
    // in that order too, and only its "on" waits. The tab's own session only: a
    // child session is new to this client, so it has nothing to turn off, and it
    // may be paused until the command after this one.
    const startsOver =
      from.followsAnother && outbound.method === "Runtime.enable" && outbound.sessionId === attach.sessionId;
    const answer = startsOver ? enableRuntimeAfresh(from, outbound) : transport.send(outbound);
    answer.then(
      (reply) => {
        // Not waited on any more: the relay closed and settled it, or the
        // connection that sent it has gone and the answer is nobody's.
        if (!from.outstanding.delete(frame.id) || closed) {
          return;
        }
        if (reply.error === undefined) {
          repliesDelivered += 1;
        }
        writeReply(from, frame.id, sessionId, reply);
      },
      (err: unknown) => {
        const awaited = from.outstanding.delete(frame.id);
        if (closed) {
          return;
        }
        const code = err instanceof CdpRelayNodeError ? err.code : "";
        const message = err instanceof Error ? err.message : String(err);
        if (awaited) {
          writeError(from, frame.id, sessionId, CDP_SERVER_ERROR, code ? `${code}: ${message}` : message);
        }
        // A refusal or a lost browser ends the relay even when the connection
        // that asked has gone, because the next one would meet it too.
        if (isSidekickRefusalCode(code)) {
          // The gates were passed at attach, so a refusal now means they moved
          // underneath the connection: the person pressed Stop, took control,
          // or dropped the access. Every later command would be refused the
          // same way, so the relay ends once with that reason rather than
          // failing one command at a time.
          failFromNode(`${code}: ${message}`);
          return;
        }
        if (code === "NOT_CONNECTED") {
          failFromNode("the browser disconnected");
        }
      },
    );
  };

  const onClientFrame = (from: CdpRelayClient, raw: string): void => {
    if (closed) {
      return;
    }
    let frame: CdpClientFrame;
    try {
      frame = JSON.parse(raw) as CdpClientFrame;
    } catch {
      log.warn(`evt=cdp-relay.bad_frame node=${transport.label} bytes=${frameSizeBytes(raw)}`);
      return;
    }
    if (typeof frame?.id !== "number" || typeof frame.method !== "string") {
      // Without an id there is nobody to answer, so there is nothing to do but
      // say so in the log.
      log.warn(`evt=cdp-relay.unaddressed_frame node=${transport.label} method=${String(frame?.method)}`);
      return;
    }
    const bytes = frameSizeBytes(raw);
    if (bytes > CDP_RELAY_MAX_COMMAND_BYTES) {
      writeError(
        from,
        frame.id,
        frame.sessionId,
        CDP_SERVER_ERROR,
        `${frame.method} is ${bytes} bytes, over the ${CDP_RELAY_MAX_COMMAND_BYTES} the relay can carry to a browser`,
      );
      return;
    }

    if (frame.sessionId) {
      // It belongs to a session the extension owns -- the attached tab, or a
      // child of it that the tab's own auto-attach produced -- so it goes
      // through untouched.
      forwardToNode(from, frame, frame.sessionId);
      return;
    }

    const outcome = answerBrowserLevelFrame(frame, shimState);
    switch (outcome.kind) {
      case "result":
        if (outcome.announceAttachedTarget) {
          announceAttachedTarget();
        }
        writeTo(from, { id: frame.id, result: outcome.result });
        return;
      case "error":
        writeTo(from, { id: frame.id, error: outcome.error });
        return;
      case "forward-to-attached-session":
        forwardToNode(from, frame, attach.sessionId);
        return;
      case "detach":
        writeTo(from, { id: frame.id, result: {} });
        void finish("the caller detached the tab", true);
        return;
    }
  };

  /**
   * A frame the browser pushed up.
   *
   * Written out as it arrives, with no queue of the relay's own: the relay must
   * not reorder what the node sent, and the only honest way to do that is to
   * put each frame on the wire the moment it is handed over.
   */
  const deliverEvent = (frame: CdpServerFrame): void => {
    if (closed) {
      return;
    }
    writeFrame(frame);
    if (isTerminalEventFrame(frame, attach)) {
      failFromNode("the browser detached the tab");
    }
  };

  server.on("request", (req, res) => {
    if (!isSameOriginCdpRequest(req)) {
      res.writeHead(403).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname.replace(/\/+$/, "");
    if (req.method !== "GET" || !path.startsWith(basePath)) {
      res.writeHead(404).end();
      return;
    }
    const rest = path.slice(basePath.length);
    if (rest === "/json/version") {
      writeJson(res, {
        Browser: attach.browser.product,
        "Protocol-Version": attach.browser.protocolVersion,
        "User-Agent": attach.browser.userAgent,
        webSocketDebuggerUrl: buildWsUrl(server, wsPath),
      });
      return;
    }
    if (rest === "/json" || rest === "/json/list") {
      // One tab, because that is what the relay serves. No
      // `webSocketDebuggerUrl`: there is no page-scoped socket here, and the
      // runtime's own readers of this list treat a missing one as "cannot
      // reach that page directly" rather than following a made-up URL.
      writeJson(res, [
        {
          id: attach.targetId,
          type: "page",
          title: attach.title,
          url: attach.url,
          description: `Sidekick relay (${transport.label})`,
        },
      ]);
      return;
    }
    res.writeHead(404).end();
  });

  server.on("upgrade", (req, socket: Duplex, head) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname.replace(/\/+$/, "");
    if (!isSameOriginCdpRequest(req) || path !== wsPath || closed) {
      socket.destroy();
      return;
    }
    if (client) {
      // One endpoint serves one attached browser, and two CDP clients on one
      // browser target would each see the other's replies.
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const connection: CdpRelayClient = { socket: ws, outstanding: new Map(), followsAnother: hadClient };
      client = connection;
      hadClient = true;
      // A reconnecting client has never been told about the tab.
      shimState.announced = false;
      log.info(`evt=cdp-relay.client_connected node=${transport.label} target=${attach.targetId}`);
      ws.on("message", (data) => onClientFrame(connection, rawDataToString(data)));
      ws.on("close", () => {
        if (client === connection) {
          client = null;
        }
        // What it was still waiting on is nobody's now. The browser may yet
        // answer, and that answer is dropped rather than handed to whoever
        // connects next.
        connection.outstanding.clear();
        // The client leaving is not the browser leaving: the endpoint stays up
        // with the tab attached, so a reconnect finds it. Whoever asked for the
        // browser is the one that ends it.
        log.info(`evt=cdp-relay.client_disconnected node=${transport.label}`);
      });
      ws.on("error", (err) => {
        log.warn(`evt=cdp-relay.client_error node=${transport.label} error=${String(err)}`);
      });
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, opts.host ?? "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
  } catch (err) {
    // The browser is attached and its banner is up, so failing to bind here
    // would leave the person with a tab under a debugger nobody is driving.
    wss.close();
    server.close();
    await transport.detach().catch(() => {});
    throw err;
  }

  const cdpUrl = `http://${authority(server)}${basePath}`;
  const wsUrl = buildWsUrl(server, wsPath);
  log.info(
    `evt=cdp-relay.started node=${transport.label} target=${attach.targetId} ` +
      `product="${attach.browser.product}" port=${(server.address() as AddressInfo).port}`,
  );

  return {
    cdpUrl,
    wsUrl,
    targetId: attach.targetId,
    ...(opts.tabId === undefined ? {} : { tabId: opts.tabId }),
    sessionId: attach.sessionId,
    browser: attach.browser,
    playwrightConnectOptions: { noDefaults: true },
    deliverEvent,
    close: (reason: string) => finish(reason, true),
    fail: (reason: string) => finish(reason, false),
    onClosed: (listener) => {
      if (closed) {
        listener(closedReason ?? "closed");
        return;
      }
      closedListeners.push(listener);
    },
    get closed() {
      return closed;
    },
    get repliesDelivered() {
      return repliesDelivered;
    },
    get closedReason() {
      return closedReason;
    },
    get clientConnected() {
      return client !== null;
    },
  };
}

/**
 * Is this frame the browser saying the attachment is over?
 *
 * `Inspector.detached` is what Chrome sends when a debugging session ends, and
 * it is what `chrome.debugger.onDetach` is: the person pressing Cancel on the
 * banner, the tab closing, or DevTools taking the session. `Target.detached
 * FromTarget` naming the attached session is the same news in the target
 * domain. Either one means every later command would fail, so the relay ends
 * rather than letting the caller find out one timeout at a time.
 */
function isTerminalEventFrame(frame: CdpServerFrame, attach: CdpRelayAttachResult): boolean {
  if (frame.method === "Inspector.detached") {
    return frame.sessionId === undefined || frame.sessionId === attach.sessionId;
  }
  if (frame.method === "Target.detachedFromTarget") {
    const params = (frame.params ?? {}) as { sessionId?: unknown; targetId?: unknown };
    return params.sessionId === attach.sessionId || params.targetId === attach.targetId;
  }
  return false;
}

/**
 * Refuse anything that came from a web page.
 *
 * The unguessable path is what keeps another process off this endpoint; this is
 * the second line, and it is the one that matters in the person's own browser,
 * where a page can reach loopback. A CDP client sends no `Origin` and a page
 * cannot suppress one. The `Host` check is the DevTools endpoint's own rule
 * against DNS rebinding: a name that resolves here from outside is not one of
 * the three spellings of this machine.
 */
function isSameOriginCdpRequest(req: http.IncomingMessage): boolean {
  if (req.headers.origin) {
    return false;
  }
  return hostHeaderIsLoopback(req.headers.host);
}

function authority(server: http.Server): string {
  const address = server.address() as AddressInfo;
  const host = address.family === "IPv6" ? `[${address.address}]` : address.address;
  return `${host}:${address.port}`;
}

function buildWsUrl(server: http.Server, path: string): string {
  return `ws://${authority(server)}${path}`;
}

function writeJson(res: http.ServerResponse, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(200, {
    "content-type": "application/json; charset=UTF-8",
    "content-length": String(Buffer.byteLength(payload)),
    // Chrome's own endpoint sends this and some clients check it.
    "cache-control": "no-cache",
  });
  res.end(payload);
}
