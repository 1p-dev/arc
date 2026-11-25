import { GatewayRequestError } from "@/gateway/requestError";
import { openAppSocket, type AppSocket, type AppSocketOptions } from "./app-socket";
import { APP_SESSION_CONTEXT, type AppContext, type AppThemeMode } from "./app-frame-protocol";
import { relayAppPort, type AppRelay, type AppRelayOptions, type AppTransport, type PortLike } from "./app-relay";
import { renewAppSession, renewDelayMs, type AppSession, type UiRequest } from "./app-session";

/**
 * The app connection host: everything the page holds for one open app. It opens the app's own gateway connection
 * with the app's credential (`app-socket.ts`), relays the frame's one port to it (`app-relay.ts`), renews the
 * credential at two-thirds of its lifetime on the page's own connection, and closes it all with the frame.
 *
 * The page's context (`AppContext`: project, agent, chat, person, theme, locale) is the host's too. It is told to the
 * frame on attach and on every change, and its project is stamped on every request the app makes on its connection
 * and told to the gateway when the connection comes up and on every switch (`apps.session.context`), so the gateway
 * holds each call, and each event, to the project the person is in. The frame can set none of it: its requests are
 * read down to `{ id, method, params }` by the relay, and the stamp is added here, after.
 *
 * The credential stays here, in memory, and is never posted to the frame. One port per frame: a second is closed
 * unanswered. When the connection ends by itself (the runtime refused or closed it, or a renewal was refused) the
 * host closes and says why through `onEnded`, and the page offers to open the app again, which mints a new session.
 */

export type AppConnectionHost = {
  attachPort: (port: PortLike) => void;
  /** Arc's look: told to the frame now, and on connect when it has not connected yet. Part of the context. */
  setTheme: (mode: AppThemeMode) => void;
  /**
   * The page's context, changed: kept now, told to the frame when it differs, and, when the project differs, told to
   * the gateway first so the next request and the next event are the new project's.
   */
  setContext: (context: AppContext) => void;
  dispose: () => void;
};

export type AppHostOptions = {
  session: AppSession;
  /** The gateway's WebSocket address: the page's own, in memory (`GatewayClient.socketUrl`). */
  socketUrl: string;
  /** The page's own connection, for `apps.session.renew` and nothing else. */
  uiRequest: UiRequest;
  onEnded: (reason: string) => void;
  /** What the app's port asks of the page (`app-relay.ts`): the page checks each and acts, or does nothing. */
  relay?: AppRelayOptions;
  /** The page's context when the app opens: its project is the stamp on every request until the page says another. */
  context: AppContext;
  openSocket?: (options: AppSocketOptions) => AppSocket;
  now?: () => number;
};

/** How long to wait before asking again when the page's own connection gave no answer to a renewal. */
const RENEW_RETRY_MS = 30_000;

export function createAppConnectionHost(options: AppHostOptions): AppConnectionHost {
  const { session, uiRequest } = options;
  const { credential } = session;
  const open = options.openSocket ?? openAppSocket;
  const now = options.now ?? Date.now;
  let closed = false;
  let portTaken = false;
  let relay: AppRelay | null = null;
  let renewTimer: ReturnType<typeof setTimeout> | null = null;
  let context: AppContext = options.context;

  const close = () => {
    closed = true;
    if (renewTimer) clearTimeout(renewTimer);
    renewTimer = null;
    // The socket says "disconnected" through the relay before the port closes.
    socket.close();
    relay?.close();
  };

  const finish = (reason: string) => {
    if (closed) return;
    close();
    options.onEnded(reason);
  };

  const socket = open({
    url: options.socketUrl,
    credential,
    onEvent: (event, payload, seq) => relay?.send({ t: "evt", event, payload, ...(seq !== undefined ? { seq } : {}) }),
    onStatus: (status, detail) => {
      relay?.send({ t: "status", status });
      // A new connection starts with no project: tell the gateway the one the person is in, each time it comes up.
      if (status === "connected") tellGatewayProject();
      if (detail.final) finish(detail.reason ?? "The app's connection ended.");
    },
  });

  /** The app's requests, each stamped with the host's project at the moment it is sent. */
  const transport: AppTransport = { request: (method, params) => socket.request(method, params, context.projectId) };

  function tellGatewayProject() {
    if (closed) return;
    // An answer that is not ok (a gateway that does not know the method) changes nothing here: the stamp holds the line.
    socket.request(APP_SESSION_CONTEXT, {}, context.projectId).catch(() => {});
  }

  const renewIn = (delayMs: number, expiresAt: number) => {
    renewTimer = setTimeout(() => {
      renewTimer = null;
      renewAppSession(uiRequest, credential).then(
        (next) => {
          if (!closed) renewIn(renewDelayMs(next, now()), next);
        },
        (error: unknown) => {
          if (closed) return;
          // No answer is not a refusal: the page's own connection may be coming back. Ask again while time is left.
          if (error instanceof GatewayRequestError && now() + RENEW_RETRY_MS < expiresAt) {
            renewIn(RENEW_RETRY_MS, expiresAt);
            return;
          }
          finish(error instanceof Error ? error.message : "The app's session could not be renewed.");
        },
      );
    }, delayMs);
  };
  renewIn(renewDelayMs(session.expiresAt, now()), session.expiresAt);

  function setContext(next: AppContext) {
    if (closed || JSON.stringify(next) === JSON.stringify(context)) return;
    const previous = context;
    context = next;
    // The gateway first: by the time the frame hears of the switch, its next request is held to the new project.
    if (next.projectId !== previous.projectId && socket.status === "connected") tellGatewayProject();
    if (next.theme !== previous.theme) relay?.send({ t: "theme", mode: next.theme });
    relay?.send({ t: "context", context: next });
  }

  return {
    attachPort(port) {
      if (closed || portTaken) {
        try {
          port.close();
        } catch {
          /* already closed */
        }
        return;
      }
      portTaken = true;
      relay = relayAppPort(port, transport, options.relay);
      relay.send({ t: "theme", mode: context.theme });
      relay.send({ t: "context", context });
      relay.send({ t: "status", status: socket.status });
    },
    setTheme: (mode) => setContext({ ...context, theme: mode }),
    setContext,
    dispose() {
      if (!closed) close();
    },
  };
}
