import { GatewayRequestError } from "@/gateway/requestError";
import { openAppSocket, type AppSocket, type AppSocketOptions } from "./app-socket";
import type { AppThemeMode } from "./app-frame-protocol";
import { relayAppPort, type AppRelay, type AppRelayOptions, type PortLike } from "./app-relay";
import { renewAppSession, renewDelayMs, type AppSession, type UiRequest } from "./app-session";

/**
 * The app connection host: everything the page holds for one open app. It opens the app's own gateway connection
 * with the app's credential (`app-socket.ts`), relays the frame's one port to it (`app-relay.ts`), renews the
 * credential at two-thirds of its lifetime on the page's own connection, and closes it all with the frame.
 *
 * The credential stays here, in memory, and is never posted to the frame. One port per frame: a second is closed
 * unanswered. When the connection ends by itself (the runtime refused or closed it, or a renewal was refused) the
 * host closes and says why through `onEnded`, and the page offers to open the app again, which mints a new session.
 */

export type AppConnectionHost = {
  attachPort: (port: PortLike) => void;
  /** Arc's look: told to the frame now, and on connect when it has not connected yet. */
  setTheme: (mode: AppThemeMode) => void;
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
  /** Arc's look when the app opens. */
  theme?: AppThemeMode;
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
  let theme: AppThemeMode | undefined = options.theme;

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
      if (detail.final) finish(detail.reason ?? "The app's connection ended.");
    },
  });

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
      relay = relayAppPort(port, socket, options.relay);
      if (theme) relay.send({ t: "theme", mode: theme });
      relay.send({ t: "status", status: socket.status });
    },
    setTheme(mode) {
      if (mode === theme) return;
      theme = mode;
      relay?.send({ t: "theme", mode });
    },
    dispose() {
      if (!closed) close();
    },
  };
}
