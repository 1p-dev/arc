import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { isAppName } from "@/lib/app-routes";
import { createAppConnectionHost, type AppConnectionHost } from "./app-connection-host";
import { catalogueChatLookup, createAppChatOpener } from "./app-open-chat";
import { mintAppSession, type AppSession, type UiRequest } from "./app-session";
import { getArcApp, type ArcAppView } from "./apps-registry-api";

export type AppSessionState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; app: ArcAppView; session: AppSession; host: AppConnectionHost }
  | { status: "ended"; app: ArcAppView; message: string };

/**
 * Opens one of Arc's own apps for its page: reads the app (`apps.get`), mints its session on the page's own connection
 * (`apps.session.mint`) and starts its connection host. Opening is the operator's: it runs only because they opened
 * the page, never for an app or an agent.
 *
 * It starts once the page's own connection first comes up and is kept through a blip of it: the app's connection has
 * its own reconnect, and a session the runtime no longer knows ends the app with a reason. `reopen` mints a new
 * session and a new frame; leaving the page closes the app. When the app asks to open a chat, the page opens it if the
 * person's own chat catalogue has it (`app-open-chat.ts`), which leaves the page and so closes the app.
 */
export function useAppSession(name: string): { state: AppSessionState; reopen: () => void } {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const [everConnected, setEverConnected] = useState(status === "connected");
  if (status === "connected" && !everConnected) setEverConnected(true);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<AppSessionState>({ status: "loading" });
  const navigate = useNavigate();
  // The app's opener outlives renders: it reads the router's latest navigate, set after each render.
  const navigateRef = useRef(navigate);
  useEffect(() => {
    navigateRef.current = navigate;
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
        if (!app.places.includes("page")) throw new Error("This app is not made to open as a page.");
        const session = await mintAppSession(uiRequest, { source: "arc", name });
        if (cancelled) return;
        host = createAppConnectionHost({
          session,
          socketUrl: gateway.socketUrl,
          uiRequest,
          onEnded: (message) => {
            if (!cancelled) setState({ status: "ended", app, message });
          },
          onOpenChat: createAppChatOpener({
            lookup: catalogueChatLookup(uiRequest),
            navigate: (path) => {
              if (!cancelled) navigateRef.current(path);
            },
          }),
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
  }, [attempt, everConnected, gateway, name]);

  const reopen = useCallback(() => setAttempt((n) => n + 1), []);
  return { state, reopen };
}
