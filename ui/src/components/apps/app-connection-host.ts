import { GatewayRequestError } from "@/gateway/requestError";
import { openAppSocket, type AppSocket, type AppSocketOptions } from "./app-socket";
import { APP_SESSION_CONTEXT, type AppContext, type AppThemeMode } from "./app-frame-protocol";
import { relayAppPort, type AppRelay, type AppRelayOptions, type AppTransport, type PortLike } from "./app-relay";
import { AppSessionError, renewAppSession, renewDelayMs, type AppSession, type UiRequest } from "./app-session";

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
 * unanswered.
 *
 * When the connection ends by itself (a gateway restart forgets the session, the runtime refused or closed it, or a
 * renewal was refused), the host mints a new session (`remint`) and opens a new connection with it, under the same
 * relay and the same frame (Frank, 26 Nov 2026 09:31: nothing may take a box from the person typing in it, and a frame
 * replaced takes everything typed in it). The frame only hears its status go to connecting and back. A few quick
 * tries first; then `onReconnecting(true)` (the page shows "Reconnecting…" over the living frame) and a try once a
 * minute, for as long as it takes (a roll restarts the gateway for minutes). Only a mint the runtime refuses ends the
 * app, through `onEnded`. A host given no `remint` ends at once, as before.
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
  /**
   * Tell a shared app frame which of its declared views to show (`{ t: "show", view }`). Kept and sent on port attach
   * if the frame has not connected yet.
   */
  showView: (view: string) => void;
  /**
   * The page's own connection is back: a new session waiting for its next try is minted now, not up to a minute later
   * (after a roll the person would otherwise wait with "Reconnecting…" up). Nothing waiting, nothing done.
   */
  retryNow: () => void;
  dispose: () => void;
};

export type AppHostOptions = {
  session: AppSession;
  /** The gateway's WebSocket address: the page's own, in memory (`GatewayClient.socketUrl`). */
  socketUrl: string;
  /** The page's own connection, for `apps.session.renew` and nothing else. */
  uiRequest: UiRequest;
  onEnded: (reason: string) => void;
  /** A new session for the same app, in the same project and place: the mint the page opened it with. */
  remint?: () => Promise<AppSession>;
  /** Whether the host is still reconnecting after its quick tries: the page says so over the frame, never instead of it. */
  onReconnecting?: (reconnecting: boolean) => void;
  /** What the app's port asks of the page (`app-relay.ts`): the page checks each and acts, or does nothing. */
  relay?: AppRelayOptions;
  /** The page's context when the app opens: its project is the stamp on every request until the page says another. */
  context: AppContext;
  openSocket?: (options: AppSocketOptions) => AppSocket;
  now?: () => number;
};

/** How long to wait before asking again when the page's own connection gave no answer to a renewal. */
const RENEW_RETRY_MS = 30_000;

/** When to try a new session after the connection ended: at once, then twice more within about twenty seconds. */
export const REMINT_QUICK_MS = [0, 5_000, 15_000] as const;
/** Then once a minute, until the gateway is back or refuses the app (Arc lead, 26 Nov 2026: a roll takes minutes). */
export const REMINT_SLOW_MS = 60_000;

/** A gateway still starting answers with these; anything else it answers is the runtime refusing the app. */
const STILL_STARTING = /unavailable|starting|busy|timeout|overloaded/i;

/** Whether a failed mint is the runtime refusing the app (it ends), rather than no gateway yet (try again). */
function refusesApp(error: unknown): boolean {
  if (error instanceof GatewayRequestError) return false;
  return error instanceof AppSessionError && !STILL_STARTING.test(error.code);
}

export function createAppConnectionHost(options: AppHostOptions): AppConnectionHost {
  const { uiRequest } = options;
  const open = options.openSocket ?? openAppSocket;
  const now = options.now ?? Date.now;
  let { credential } = options.session;
  let closed = false;
  let portTaken = false;
  let relay: AppRelay | null = null;
  let renewTimer: ReturnType<typeof setTimeout> | null = null;
  let remintTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnecting = false;
  let context: AppContext = options.context;
  let currentView: string | null = null;
  const stopTimers = () => {
    if (renewTimer) clearTimeout(renewTimer);
    if (remintTimer) clearTimeout(remintTimer);
    renewTimer = remintTimer = null;
  };
  const close = () => {
    closed = true;
    stopTimers();
    // The socket says "disconnected" through the relay before the port closes.
    socket.close();
    relay?.close();
  };
  const end = (reason: string) => {
    if (closed) return;
    close();
    options.onEnded(reason);
  };
  const setReconnecting = (next: boolean) => {
    if (reconnecting === next) return;
    reconnecting = next;
    options.onReconnecting?.(next);
  };

  /** The connection of the moment: replaced, under the same relay and frame, when the session is minted again. */
  let socket = null as unknown as AppSocket;
  /** New sessions tried since the app was last connected: the quick ones first, then one a minute. */
  let tries = 0;
  let reminting = false;

  /** The app's connection with one credential; one replaced by a newer connection is no longer heard. */
  function openWith(credential: string): AppSocket {
    const connectWith = { url: options.socketUrl, credential };
    let opened: AppSocket | null = null;
    opened = open({
      ...connectWith,
      onEvent: (event, payload, seq) => {
        if (opened && opened === socket) relay?.send({ t: "evt", event, payload, ...(seq !== undefined ? { seq } : {}) });
      },
      onStatus: (status, detail) => {
        if (!opened || opened !== socket) return;
        relay?.send({ t: "status", status });
        // Closing with the frame: it heard "disconnected", and nothing more is done.
        if (closed) return;
        // A new connection starts with no project: tell the gateway the one the person is in, each time it comes up.
        if (status === "connected") {
          tries = 0;
          setReconnecting(false);
          tellGatewayProject();
        }
        if (detail.final) lost(detail.reason ?? "The app's connection ended.");
      },
    });
    return opened;
  }
  socket = openWith(credential);

  /** The app's requests, each stamped with the host's project at the moment it is sent, on the connection of the moment. */
  const transport: AppTransport = { request: (method, params) => socket.request(method, params, context.projectId) };
  function tellGatewayProject() {
    if (closed) return;
    // An answer that is not ok (a gateway that does not know the method) changes nothing here: the stamp holds the line.
    socket.request(APP_SESSION_CONTEXT, {}, context.projectId).catch(() => {});
  }

  /** The session can no longer carry the app: a new one, under the same frame, or the end when there is no mint. */
  function lost(reason: string) {
    if (closed || reminting || remintTimer) return;
    if (!options.remint) return end(reason);
    if (renewTimer) clearTimeout(renewTimer);
    renewTimer = null;
    remintSoon();
  }
  function remintSoon() {
    const quick = tries < REMINT_QUICK_MS.length;
    // The quick tries have not brought it back: the page says so over the frame, and the tries slow to one a minute.
    if (!quick) setReconnecting(true);
    const delayMs = quick ? REMINT_QUICK_MS[tries] : REMINT_SLOW_MS;
    tries += 1;
    remintTimer = setTimeout(remintNow, delayMs);
  }
  function remintNow() {
    remintTimer = null;
    if (closed || !options.remint) return;
    reminting = true;
    options.remint().then(
      (next) => {
        reminting = false;
        if (closed) return;
        ({ credential } = next);
        const old = socket;
        // The new connection first, so what the old one says as it closes is no longer the frame's.
        socket = openWith(credential);
        old.close();
        renewIn(renewDelayMs(next.expiresAt, now()), next.expiresAt);
      },
      (error: unknown) => {
        reminting = false;
        if (closed) return;
        if (refusesApp(error)) return end(error instanceof Error ? error.message : "The app could not be opened again.");
        remintSoon();
      },
    );
  }

  const renewIn = (delayMs: number, expiresAt: number) => {
    renewTimer = setTimeout(() => {
      renewTimer = null;
      const renewing = credential;
      renewAppSession(uiRequest, renewing).then(
        (next) => {
          if (!closed && renewing === credential) renewIn(renewDelayMs(next, now()), next);
        },
        (error: unknown) => {
          if (closed || renewing !== credential) return;
          // No answer is not a refusal: the page's own connection may be coming back. Ask again while time is left.
          if (error instanceof GatewayRequestError && now() + RENEW_RETRY_MS < expiresAt) {
            renewIn(RENEW_RETRY_MS, expiresAt);
            return;
          }
          lost(error instanceof Error ? error.message : "The app's session could not be renewed.");
        },
      );
    }, delayMs);
  };
  renewIn(renewDelayMs(options.session.expiresAt, now()), options.session.expiresAt);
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
      if (currentView !== null) relay.send({ t: "show", view: currentView });
    },
    setTheme: (mode) => setContext({ ...context, theme: mode }),
    setContext,
    showView(view) {
      if (closed || !view) return;
      currentView = view;
      relay?.send({ t: "show", view });
    },
    retryNow() {
      if (closed || reminting || !remintTimer) return;
      clearTimeout(remintTimer);
      remintNow();
    },
    dispose() {
      if (!closed) close();
    },
  };
}
