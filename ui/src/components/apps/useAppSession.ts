import { useCallback, useEffect, useRef, useState } from "react";
import { useTheme } from "next-themes";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { isAppName } from "@/lib/app-routes";
import { createAppConnectionHost, type AppConnectionHost } from "./app-connection-host";
import { createAppOpener, pageOpenCheck, type AppOpenAsk } from "./app-open";
import { mintAppSession, type AppSession, type UiRequest } from "./app-session";
import { appThemeMode } from "./app-view";
import { getArcApp, type ArcAppView } from "./apps-registry-api";

export type AppSessionState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; app: ArcAppView; session: AppSession; host: AppConnectionHost }
  | { status: "ended"; app: ArcAppView; message: string };

/** Where an app is shown: its manifest must name the place (`app.json` `places`). */
export type AppShownPlace = "page" | "panel" | "window";

const PLACE_REFUSED: Record<AppShownPlace, string> = {
  page: "This app is not made to open as a page.",
  panel: "This app is not made to open in a side panel.",
  window: "This app is not made to open in a window.",
};

export type AppSessionOptions = {
  name: string;
  place: AppShownPlace;
  /** The project the app is opened in: the one it reaches, and the one whose chats it may open. */
  projectId: string;
  /** Opens what the app asked for, once the page's own connection has allowed it. */
  onOpen: (ask: AppOpenAsk) => void;
  /** The app says what it shows now (`app-view.ts`). */
  onView?: (query: string) => void;
  /** The app asks for a window of its own: only a place that can give one passes this. */
  onPopout?: () => void;
};

/**
 * Opens one of Arc's own apps for a place: reads the app (`apps.get`), mints its session on the page's own connection
 * (`apps.session.mint`, in `projectId`) and starts its connection host. Opening is the operator's: it runs only because
 * they opened the page, the tab or the window, never for an app or an agent.
 *
 * It starts once the page's own connection first comes up and is kept through a blip of it: the app's connection has
 * its own reconnect, and a session the runtime no longer knows ends the app with a reason. `reopen` mints a new
 * session and a new frame. Nothing else does: a new theme is told to the frame over its port, and the callbacks are
 * read through refs, so the frame is never reloaded or resized under the person's input (operator, 23 Nov 2026).
 */
export function useAppSession(options: AppSessionOptions): { state: AppSessionState; reopen: () => void } {
  const { name, place, projectId } = options;
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const { resolvedTheme } = useTheme();
  const theme = appThemeMode(resolvedTheme);
  const [everConnected, setEverConnected] = useState(status === "connected");
  if (status === "connected" && !everConnected) setEverConnected(true);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<AppSessionState>({ status: "loading" });
  // The callbacks and the theme outlive renders: the host reads the latest, set after each render.
  const latest = useRef({ options, theme });
  useEffect(() => {
    latest.current = { options, theme };
  });

  useEffect(() => {
    if (!isAppName(name)) {
      setState({ status: "error", message: "There is no app with that name." });
      return;
    }
    if (!everConnected) return;
    let cancelled = false;
    let host: AppConnectionHost | null = null;
    const uiRequest: UiRequest = (method, params) => gateway.request(method, params);
    setState({ status: "loading" });
    void (async () => {
      try {
        const app = await getArcApp(uiRequest, name);
        if (!app.places.includes(place)) throw new Error(PLACE_REFUSED[place]);
        const session = await mintAppSession(uiRequest, { source: "arc", name, projectId });
        if (cancelled) return;
        const open = createAppOpener({
          check: pageOpenCheck(uiRequest, projectId),
          open: (ask) => {
            if (!cancelled) latest.current.options.onOpen(ask);
          },
        });
        host = createAppConnectionHost({
          session,
          socketUrl: gateway.socketUrl,
          uiRequest,
          theme: latest.current.theme,
          onEnded: (message) => {
            if (!cancelled) setState({ status: "ended", app, message });
          },
          relay: {
            onOpen: open,
            onView: (query) => {
              if (!cancelled) latest.current.options.onView?.(query);
            },
            onPopout: () => {
              if (!cancelled) latest.current.options.onPopout?.();
            },
          },
        });
        setState({ status: "ready", app, session, host });
      } catch (error) {
        if (!cancelled) setState({ status: "error", message: error instanceof Error ? error.message : "The app could not be opened." });
      }
    })();
    return () => {
      cancelled = true;
      host?.dispose();
    };
  }, [attempt, everConnected, gateway, name, place, projectId]);

  const host = state.status === "ready" ? state.host : null;
  useEffect(() => {
    host?.setTheme(theme);
  }, [host, theme]);

  const reopen = useCallback(() => setAttempt((n) => n + 1), []);
  return { state, reopen };
}
