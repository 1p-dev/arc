import type { Frame, HelloPayload, ResponseFrame } from "@/gateway/types";
import { GatewayRequestError, REQUEST_TIMEOUT_MS } from "@/gateway/requestError";
import type { AppStatus } from "./app-frame-protocol";

/**
 * An app's own gateway connection: the credential-only transport. It speaks the gateway's v3 protocol (the challenge,
 * the connect request, hello-ok, then `req`/`res`/`event` frames and the tick) as `GatewayClient` does, and nothing
 * else it does: the connect frame's `auth` is `{ appCredential }` alone, with no device, no signature and no other
 * token, and the runtime sets the client's identity and scopes from the credential, not from this frame.
 *
 * It holds no state outside itself. It reads and writes no browser storage (not the page's stored gateway config, its
 * device identity or its tokens), and it never signs anyone out: a refused connect or a policy close ends this
 * connection and says so, and the operator's own connection is not touched. `app-socket.test.ts` holds it to that. That is why it is not built on `GatewayClient`, whose connect signs
 * with the page's device key and whose refusal paths clear the page's credentials.
 *
 * A dropped socket reconnects with the same credential a few times; a refusal or a policy close (the credential was
 * revoked or expired, or the app removed) is final.
 */

export const APP_CLIENT_ID = "player-one-app";
export const APP_CLIENT_MODE = "app";

const PROTOCOL_VERSION = 3;
const HANDSHAKE_DEADLINE_MS = 20_000;
const RECONNECT_DELAYS_MS = [1_000, 2_000, 4_000, 7_000, 7_000] as const;
const POLICY_CLOSE = 1008;

export type AppSocketStatusDetail = { final: boolean; reason?: string };

export type AppSocketOptions = {
  url: string;
  credential: string;
  onEvent: (event: string, payload: unknown, seq?: number) => void;
  onStatus: (status: AppStatus, detail: AppSocketStatusDetail) => void;
  /** Tests hand in a fake socket. */
  createSocket?: (url: string) => WebSocket;
  newId?: () => string;
};

export type AppSocket = {
  readonly status: AppStatus;
  /**
   * `project` is the host's current project, stamped on the request frame: the gateway holds the call to it. Only the
   * host passes it; the connect request has none, and an app's own request never reaches here with one.
   */
  request: (method: string, params: Record<string, unknown>, project?: string) => Promise<ResponseFrame>;
  close: () => void;
};

/** The connect request, exactly: the credential and nothing that could identify or sign as the page's device. */
export function appConnectFrame(id: string, credential: string) {
  return {
    type: "req" as const,
    id,
    method: "connect",
    params: {
      minProtocol: PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      client: { id: APP_CLIENT_ID, version: "0.1.0", platform: "web", mode: APP_CLIENT_MODE },
      role: "operator",
      auth: { appCredential: credential },
    },
  };
}

type Pending = { resolve: (res: ResponseFrame) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };

export function openAppSocket(options: AppSocketOptions): AppSocket {
  const create = options.createSocket ?? ((url: string) => new WebSocket(url));
  const newId = options.newId ?? (() => crypto.randomUUID());
  const pending = new Map<string, Pending>();
  let ws: WebSocket | null = null;
  let phase: "challenge" | "authenticating" | "open" = "challenge";
  let status: AppStatus = "connecting";
  let ended = false;
  let everConnected = false;
  let attempt = 0;
  let connectId = "";
  let tickIntervalMs = 0;
  let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  let tickTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  const setStatus = (next: AppStatus, detail: AppSocketStatusDetail = { final: false }) => {
    status = next;
    options.onStatus(next, detail);
  };

  const clearTimers = () => {
    for (const timer of [handshakeTimer, tickTimer, reconnectTimer]) if (timer) clearTimeout(timer);
    handshakeTimer = tickTimer = reconnectTimer = null;
  };

  const rejectPending = (message: string) => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new GatewayRequestError(message, "connection_lost"));
      pending.delete(id);
    }
  };

  /** Lets go of the socket without waiting for a close event a dead link may never deliver. */
  const detach = () => {
    const socket = ws;
    ws = null;
    if (!socket) return;
    socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
    if (socket.readyState < WebSocket.CLOSING) {
      try {
        socket.close();
      } catch {
        /* already failing */
      }
    }
  };

  const end = (reason: string) => {
    if (ended) return;
    ended = true;
    detach();
    clearTimers();
    rejectPending("The app's connection ended");
    setStatus("disconnected", { final: true, reason });
  };

  const retry = (reason: string) => {
    if (ended) return;
    if (!everConnected || attempt >= RECONNECT_DELAYS_MS.length) return end(reason);
    setStatus("connecting");
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!ended) open();
    }, RECONNECT_DELAYS_MS[attempt++]);
  };

  const lose = (reason: string) => {
    detach();
    clearTimers();
    rejectPending("Connection closed");
    retry(reason);
  };

  const armTick = () => {
    if (tickTimer) clearTimeout(tickTimer);
    tickTimer = tickIntervalMs > 0 ? setTimeout(() => lose("Connection lost"), tickIntervalMs * 2) : null;
  };

  const onHello = (res: ResponseFrame) => {
    if (handshakeTimer) clearTimeout(handshakeTimer);
    handshakeTimer = null;
    if (!res.ok) return end(res.error?.message || "The runtime refused the app's connection.");
    tickIntervalMs = (res.payload as HelloPayload | undefined)?.policy?.tickIntervalMs ?? 0;
    phase = "open";
    everConnected = true;
    attempt = 0;
    armTick();
    setStatus("connected");
  };

  const onFrame = (socket: WebSocket, raw: unknown) => {
    if (socket !== ws) return;
    let frame: Frame;
    try {
      frame = JSON.parse(String(raw)) as Frame;
    } catch {
      return;
    }
    if (!frame || typeof frame !== "object") return;
    if (phase === "challenge") {
      if (frame.type === "event" && frame.event === "connect.challenge") {
        phase = "authenticating";
        connectId = newId();
        socket.send(JSON.stringify(appConnectFrame(connectId, options.credential)));
      }
      return;
    }
    if (phase === "authenticating") {
      if (frame.type === "res" && frame.id === connectId) onHello(frame);
      return;
    }
    if (frame.type === "res") {
      const entry = pending.get(frame.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(frame.id);
      entry.resolve(frame);
    } else if (frame.type === "event") {
      if (frame.event === "tick") armTick();
      options.onEvent(frame.event, frame.payload, frame.seq);
    }
  };

  const open = () => {
    phase = "challenge";
    const socket = create(options.url);
    ws = socket;
    handshakeTimer = setTimeout(() => lose("The runtime did not answer in time"), HANDSHAKE_DEADLINE_MS);
    socket.onmessage = (event) => onFrame(socket, event.data);
    socket.onerror = () => {
      /* the close event follows */
    };
    socket.onclose = (event) => {
      if (socket !== ws) return;
      ws = null;
      clearTimers();
      rejectPending("Connection closed");
      // A policy close is the runtime ending this credential: revoked, expired, or the app removed.
      if (event.code === POLICY_CLOSE) return end(event.reason || "The runtime closed the app's connection.");
      retry(event.reason || "Connection closed");
    };
  };

  open();

  return {
    get status() {
      return status;
    },
    request(method, params, project) {
      return new Promise<ResponseFrame>((resolve, reject) => {
        const socket = ws;
        if (status !== "connected" || phase !== "open" || !socket) {
          reject(new GatewayRequestError("Not connected", "not_connected"));
          return;
        }
        const id = newId();
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new GatewayRequestError(`Request ${method} timed out`, "timeout"));
        }, REQUEST_TIMEOUT_MS);
        pending.set(id, { resolve, reject, timer });
        socket.send(JSON.stringify({ type: "req", id, method, params, ...(project ? { project } : {}) }));
      });
    },
    close: () => end("closed"),
  };
}
