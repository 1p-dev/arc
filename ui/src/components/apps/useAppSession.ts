import { useCallback, useEffect, useRef, useState } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { appAddress, isAppName } from "@/lib/app-routes";
import { createAppConnectionHost, type AppConnectionHost } from "./app-connection-host";
import { createAppOpener, pageOpenCheck, waitForFrameFocus, type AppOpenAsk } from "./app-open";
import { AppSessionError, mintAppSession, type AppRefWire, type AppSession, type UiRequest } from "./app-session";
import {
  createAppVoiceCaptureGate,
  type AppVoiceCaptureAsk,
} from "./app-voice-capture";
import type { AppContext, AppVoiceCaptureResult } from "./app-frame-protocol";
import { getApp, type ArcAppView } from "./apps-registry-api";
import { useAppContext } from "./useAppContext";

export type AppSessionState =
  | { status: "loading" }
  | { status: "error"; message: string; code?: string; reason?: string }
  | { status: "ready"; app: ArcAppView; session: AppSession; host: AppConnectionHost }
  /** The runtime refused the app: `session` is the frame's, kept on screen (with what was typed) under the notice. */
  | { status: "ended"; app: ArcAppView; message: string; session?: AppSession };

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
  /**
   * A project's app (A-1126-04): the project whose app it is. Its places pass it as `projectId` too, since a project's
   * app is held to its own project (`permissions/project-fence.ts`). Absent for one of Arc's own apps.
   */
  appProjectId?: string | null;
  /** The chat the host opens the app beside or for (a tab's chat, a window's host chat, a page's `?chat=`), if any. */
  chat?: string | null;
  /** Opened in a pretend project (D-1127): never enters All projects or opens across projects. */
  pretend?: boolean;
  /** Opened bare / from Dashboard: inherit `allProjects` from the shell even when `chat` is supplied for arc tabs. */
  allowAllProjects?: boolean;
  /** Configurable page id owning this tab, passed to `apps.session.mint` so the runtime resolves `scope: "site"`. */
  pageId?: string;
  /** Configurable page item id for this tab, passed to `apps.session.mint` alongside `pageId`. */
  itemId?: string;
  /** Stored item has `scope: "site"`: context is always `allProjects: true` and ignores pins. */
  siteWide?: boolean;
  /** Opens what the app asked for, once the page's own connection has allowed it. */
  onOpen: (ask: AppOpenAsk, info?: { context: AppContext; verifiedAgentId?: string }) => void;
  /** The app says what it shows now (`app-view.ts`). */
  onView?: (query: string) => void;
  /** The app reports a non-negative integer count for one of its declared views (`app-view.ts`). */
  onCount?: (view: string, n: number) => void;
  /** The app asks for a window of its own: only a place that can give one passes this. */
  onPopout?: () => void;
  /** Host-delegated voice capture: runs on Arc's own origin when the app asks via its MessagePort. */
  onVoiceCapture?: (ask: AppVoiceCaptureAsk, context: AppContext) => Promise<AppVoiceCaptureResult | null>;
  /**
   * Whether the app's own frame has the page's focus (`AppView` holds the iframe): an open the app asks for is taken
   * only then, so a press elsewhere in Arc never opens what a hidden or idle app asks (5d06abdb's review of #404).
   * Absent, nothing opens.
   */
  frameHasFocus?: () => boolean;
};

/**
 * Opens an app of this installation for a place, one of Arc's own or a project's (A-1126-04): reads the app (`apps.get`), mints its session on the page's own connection
 * (`apps.session.mint`, in `projectId`) and starts its connection host. Opening is the operator's: it runs only because
 * they opened the page, the tab or the window, never for an app or an agent.
 *
 * It starts once the page's own connection first comes up and is kept through a blip of it: the app's connection has
 * its own reconnect, and a session the runtime no longer knows (a gateway restart) is minted again by the host under
 * the same frame, so nothing typed in it is lost (Frank, 26 Nov 2026 09:31); `reconnecting` says when that is taking
 * longer than a few quick tries. Only a mint the runtime refuses ends the app, and its frame stays on screen under the
 * notice. `reopen` mints a new session and a new frame. Nothing else does: a new theme, a project the person switches to, another chat or a new
 * language is told to the frame as its context over its port (`useAppContext`, `app-connection-host.ts`), and the
 * callbacks are read through refs, so the frame is never reloaded or resized under the person's input (operator,
 * 23 Nov 2026).
 */
export function useAppSession(options: AppSessionOptions): { state: AppSessionState; reopen: () => void; reconnecting: boolean } {
  const { name, place, projectId } = options;
  const appProjectId = options.appProjectId ?? null;
  const pretend = options.pretend === true;
  const allowAllProjects = options.allowAllProjects === true;
  const pageId = options.pageId;
  const itemId = options.itemId;
  const siteWide = options.siteWide === true;
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  // A project's own app stays in its own project when the person switches (A-1126-04); Arc's own follow the switch.
  // A whole-site item always sees every project and ignores project/pretend pins.
  const context = useAppContext({
    projectId,
    chat: options.chat ?? null,
    pinned: appProjectId !== null,
    pretend,
    allowAllProjects,
    siteWide,
  });
  const [everConnected, setEverConnected] = useState(status === "connected");
  if (status === "connected" && !everConnected) setEverConnected(true);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<AppSessionState>({ status: "loading" });
  const [reconnecting, setReconnecting] = useState(false);
  // The callbacks and the context outlive renders: the host reads the latest, set after each render.
  const latest = useRef({ options, context });
  useEffect(() => {
    latest.current = { options, context };
  });

  useEffect(() => {
    if (!isAppName(name)) {
      setState({ status: "error", message: "There is no app with that name." });
      return;
    }
    if (!everConnected) return;
    let cancelled = false;
    const focusAbort = new AbortController();
    let host: AppConnectionHost | null = null;
    const uiRequest: UiRequest = (method, params) => gateway.request(method, params);
    setState({ status: "loading" });
    setReconnecting(false);
    void (async () => {
      try {
        const address = appAddress(name, appProjectId);
        const app = await getApp(uiRequest, address);
        if (!app.places.includes(place)) throw new Error(PLACE_REFUSED[place]);
        // A project's app is minted by its own ref, which names its project; one of Arc's own in the page's project.
        // Configurable page tabs also pass their stored `(pageId, itemId)` so the runtime checks `scope: "site"`.
        const baseRef: AppRefWire = address.source === "project" ? address : { source: "arc", name, projectId };
        const mintRef: AppRefWire = pageId && itemId ? { ...baseRef, pageId, itemId } : baseRef;
        const session = await mintAppSession(uiRequest, mintRef);
        if (cancelled) return;
        let resolvedAgentId: string | undefined;
        const openCheck = pageOpenCheck(uiRequest, () => latest.current.context.projectId, {
          // Cross-project opens for a runtime-attested whole-site session, or for Arc's own unpinned app while the
          // host says `allProjects`, never pretend.
          allowAllProjects: () =>
            session.siteWide === true ||
            (appProjectId === null && !pretend && latest.current.context.allProjects === true),
          onResolvedAgent: (agentId) => {
            resolvedAgentId = agentId;
          },
        });
        const inFrame = () => latest.current.options.frameHasFocus?.() === true;
        const open = createAppOpener({
          check: async (ask) => {
            resolvedAgentId = undefined;
            return openCheck(ask);
          },
          inFrame,
          waitForFrame: () => waitForFrameFocus(inFrame, undefined, focusAbort.signal),
          open: (ask) => {
            if (!cancelled) {
              latest.current.options.onOpen(ask, {
                context: latest.current.context,
                verifiedAgentId: ask.kind === "new-chat" ? resolvedAgentId : undefined,
              });
            }
          },
        });
        const voiceCapture = createAppVoiceCaptureGate({
          inFrame: () => latest.current.options.frameHasFocus?.() === true,
          capture: async (ask) => {
            if (cancelled) return null;
            const handler = latest.current.options.onVoiceCapture;
            if (!handler) throw new Error("Voice capture is not available in this host.");
            return handler(ask, latest.current.context);
          },
        });
        host = createAppConnectionHost({
          session,
          socketUrl: gateway.socketUrl,
          uiRequest,
          context: latest.current.context,
          // The same mint, for the same app in the same project, when a gateway restart forgot this one.
          remint: () => mintAppSession(uiRequest, mintRef),
          onReconnecting: (on) => {
            if (!cancelled) setReconnecting(on);
          },
          onEnded: (message) => {
            if (cancelled) return;
            setReconnecting(false);
            setState({ status: "ended", app, message, session });
          },
          relay: {
            onOpen: open,
            onCanOpen: openCheck,
            onView: (query) => {
              if (!cancelled) latest.current.options.onView?.(query);
            },
            onCount: (view, n) => {
              if (!cancelled) latest.current.options.onCount?.(view, n);
            },
            onPopout: () => {
              if (!cancelled) latest.current.options.onPopout?.();
            },
            onVoiceCapture: voiceCapture,
          },
        });
        setState({ status: "ready", app, session, host });
      } catch (error) {
        if (!cancelled) {
          setState({
            status: "error",
            message: error instanceof Error ? error.message : "The app could not be opened.",
            code: error instanceof AppSessionError ? error.code : undefined,
            reason: error instanceof AppSessionError ? error.reason : undefined,
          });
        }
      }
    })();
    return () => {
      cancelled = true;
      focusAbort.abort();
      host?.dispose();
    };
  }, [attempt, everConnected, gateway, name, place, projectId, appProjectId, pretend, pageId, itemId, siteWide]);

  const host = state.status === "ready" ? state.host : null;
  useEffect(() => {
    host?.setContext(context);
  }, [host, context]);
  // The page's own connection is back (a roll's restart is over): an app waiting to reconnect tries now, not at its
  // next once-a-minute try (the Arc lead, 26 Nov 2026, after #385's live check: up to a minute with the bar up).
  useEffect(() => {
    if (status === "connected") host?.retryNow();
  }, [host, status]);

  const reopen = useCallback(() => setAttempt((n) => n + 1), []);
  return { state, reopen, reconnecting };
}
