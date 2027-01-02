import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Info, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice as NoticeSurface, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { appFrameSrc } from "@/lib/app-routes";
import { cn } from "@/lib/utils";
import { AppFrame, type AppFrameFault } from "./AppFrame";
import { useCornerPageSlot } from "@/components/shell/corner-page-slot";
import { AppPlaceMenu, type AppPlaceMenuProps } from "./AppPlaceMenu";
import { AppVoiceCaptureBar } from "./AppVoiceCaptureBar";
import type { AppVoiceCaptureResult } from "./app-frame-protocol";
import type { AppVoiceCaptureAsk } from "./app-voice-capture";
import { useAppSession, type AppSessionOptions, type AppSessionState } from "./useAppSession";
import type { AppProject } from "./useAppProject";

/**
 * One of Arc's own apps in its sandboxed frame, with the notices around it: opening, an error, a session that ended
 * and a frame that broke its rules, each with "Open the app again" where that helps. The page, a panel tab and a
 * window all show an app through this.
 *
 * The frame's address is fixed when the app opens, from `initialQuery`: what the app later says it shows (`onView`) is
 * kept by the place and never put back on the frame, so the frame is never reloaded under the person's hand. A reload
 * of the place, or a pop-out, opens it from the kept view, and so does "Open the app again" after a fault or an end:
 * the view the app last said it showed, not the one it first opened with.
 *
 * Above the frame, outside the app, Arc draws the app's bar with the app menu (`AppPlaceMenu`): the same in every place,
 * so no app draws its own and none can fake it (Frank, 25 Nov 2026, 15:00-15:01). The menu moves the app between its
 * places and turns full screen on, the whole view (bar and frame) filling the screen; there the bar slides away and
 * comes back when the pointer nears the top, as a browser's full screen bar does.
 */

const FAULT_WORDS: Record<AppFrameFault, string> = {
  left: "The app left its page, so its connection to Arc was closed.",
  "lost-sandbox": "This app could not be kept apart from the rest of Arc, so it was closed.",
  "second-ready": "The app asked to connect a second time, so it was closed.",
};

/**
 * Said over the living frame, never instead of it, so what the person typed stays where it is (Frank, 26 Nov 2026
 * 09:31): the host reconnecting after a gateway restart, or the runtime having refused the app.
 */
function FrameBar({ role, message, onReopen }: { role: "status" | "alert"; message: string; onReopen?: () => void }) {
  return (
    <div role={role} data-app-frame-bar className="absolute inset-x-0 top-0 z-10 flex items-center justify-center gap-3 border-b bg-background/95 px-3 py-2 text-sm shadow-sm">
      <p className="text-muted-foreground">{message}</p>
      {onReopen ? (
        <Button variant="outline" size="sm" onClick={onReopen}>
          Open the app again
        </Button>
      ) : null}
    </div>
  );
}

export function Notice({
  role,
  message,
  onReopen,
  actionLabel,
  onAction,
}: {
  role: "status" | "alert";
  message: string;
  onReopen?: () => void;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div role={role} className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm">
      <p className="max-w-sm text-muted-foreground">{message}</p>
      {onReopen ? (
        <Button variant="outline" size="sm" onClick={onReopen}>
          Open the app again
        </Button>
      ) : null}
      {onAction && actionLabel ? (
        <Button variant="outline" size="sm" onClick={onAction}>
          {actionLabel}
        </Button>
      ) : null}
    </div>
  );
}

export type AppViewProps = AppSessionOptions & {
  /** The query the frame opens with (`?chat=<key>`), read once. */
  initialQuery: string;
  /** Declared view to show inside a shared frame (`{ t: "show", view }`); changes are pushed without reloading. */
  activeView?: string | null;
  /** Omit the app's own bar and corner menu when a host page (`PageView`) provides the page's controls. */
  hideChrome?: boolean;
  /** Optional Remove callback for a missing app inside a configurable page tab. */
  onRemoveMissing?: () => void;
  /**
   * Called when `apps.session.mint` refuses with `site_wide_not_confirmed` so the host page can show the matching
   * one-time confirmation dialog for `reason`, record `apps.siteWide.confirm`, and call `reopen()`.
   */
  onSiteWideNotConfirmed?: (ask: { reason?: string; message: string; reopen: () => void }) => void;
  className?: string;
  /** Hears the app's state, for a place that shows the app's title around it. */
  onState?: (state: AppSessionState) => void;
  /** Closes this place once the app menu has moved the app out of it (a tab closes itself). */
  onLeave?: () => void;
  /**
   * The app menu sits in the status corner beside the bell, not in a bar above the app (an app's page: Frank, 25 Nov
   * 2026, 19:26-19:28, "the arc app should work like any other app, not appear like an app in a container"). In full
   * screen the corner is out of sight, so the bar that hides at the top carries the menu there as it does elsewhere.
   * With no corner on screen (a test, a page outside the shell) the bar stays.
   */
  menuInCorner?: boolean;
  /** The preview pane's view of the app and how to change it, for the app menu (`AppPlaceMenu`'s `pane`). */
  pane?: AppPlaceMenuProps["pane"];
  /** Shown in the bar when a project app's files changed; Reload reopens at the current view. */
  newerVersion?: boolean;
  onDismissNewerVersion?: () => void;
};


/** Full screen on one element (the app's whole view), and whether it is on now. */
function useFullScreen(target: RefObject<HTMLElement | null>): { on: boolean; toggle: () => void } {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const sync = () => setOn(document.fullscreenElement !== null && document.fullscreenElement === target.current);
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, [target]);
  const toggle = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen?.().catch(() => {});
    else void target.current?.requestFullscreen?.().catch(() => {});
  }, [target]);
  return { on, toggle };
}

/** Shows the app once its project is known, says why when the host will not open it, and shows nothing while it is read. */
export function AppInProject({ project, children }: { project: AppProject; children: (projectId: string) => ReactNode }) {
  if (project.status === "ready") return <>{children(project.projectId)}</>;
  return project.status === "refused" ? <Notice role="alert" message={project.message} /> : null;
}

export function AppView({
  initialQuery,
  activeView = null,
  hideChrome = false,
  onRemoveMissing,
  onSiteWideNotConfirmed,
  className,
  onState,
  onLeave,
  menuInCorner = false,
  pane,
  newerVersion = false,
  onDismissNewerVersion,
  ...options
}: AppViewProps) {
  const root = useRef<HTMLDivElement | null>(null);
  const fullScreen = useFullScreen(root);
  // In full screen the bar hides until the pointer reaches the top edge. The frame takes the pointer's moves for
  // itself, so the edge is a strip of Arc's own over it, and the bar hides again when the pointer leaves it. Escape
  // leaves full screen, as the browser says, so a keyboard is never stuck behind a hidden bar.
  const [barShown, setBarShown] = useState(true);
  useEffect(() => {
    setBarShown(!fullScreen.on);
    // The menu hands focus back to its button as full screen starts; a focused bar would hold the person's eye.
    if (fullScreen.on && document.activeElement instanceof HTMLElement && root.current?.contains(document.activeElement)) {
      document.activeElement.blur();
    }
  }, [fullScreen.on]);
  const lastView = useRef<string | null>(null);
  // The app's iframe: an open it asks for is taken only while the person's focus is in it (5d06abdb's review of #404).
  const frameElement = useRef<HTMLIFrameElement | null>(null);
  const [voiceSession, setVoiceSession] = useState<{
    ask: AppVoiceCaptureAsk;
    projectId: string;
    agentId?: string;
    resolve: (result: AppVoiceCaptureResult | null) => void;
    reject: (error: Error) => void;
  } | null>(null);
  const voiceSessionRef = useRef(voiceSession);
  voiceSessionRef.current = voiceSession;
  useEffect(() => {
    return () => {
      voiceSessionRef.current?.resolve(null);
    };
  }, []);
  const handleHostVoiceCapture = useCallback(
    (ask: AppVoiceCaptureAsk, context: { projectId: string; agentId?: string | null }) =>
      new Promise<AppVoiceCaptureResult | null>((resolve, reject) => {
        setVoiceSession({ ask, projectId: context.projectId, agentId: context.agentId ?? undefined, resolve, reject });
      }),
    [],
  );
  const { state, reopen: reopenSession, reconnecting } = useAppSession({
    ...options,
    frameHasFocus: () => frameElement.current !== null && document.activeElement === frameElement.current,
    onVoiceCapture: options.onVoiceCapture ?? handleHostVoiceCapture,
    onView: (viewed) => {
      lastView.current = viewed;
      options.onView?.(viewed);
    },
  });
  const readyHost = state.status === "ready" ? state.host : null;
  const initialViewRef = useRef(activeView);
  const hasSwitchedViewRef = useRef(false);
  useEffect(() => {
    if (!activeView) return;
    if (!hasSwitchedViewRef.current && activeView === initialViewRef.current) return;
    hasSwitchedViewRef.current = true;
    readyHost?.showView(activeView);
  }, [readyHost, activeView]);
  useEffect(() => {
    onState?.(state);
  }, [onState, state]);
  const [query, setQuery] = useState(initialQuery);
  // Only a place with no frame showing (a notice) opens it again, or Reload on a newer version, so nothing moves a frame on its own.
  const reopen = useCallback(() => {
    onDismissNewerVersion?.();
    if (lastView.current !== null) setQuery(lastView.current);
    reopenSession();
  }, [onDismissNewerVersion, reopenSession]);
  const onSiteWideNotConfirmedRef = useRef(onSiteWideNotConfirmed);
  onSiteWideNotConfirmedRef.current = onSiteWideNotConfirmed;
  const notifiedNotConfirmedRef = useRef<AppSessionState | null>(null);
  useEffect(() => {
    if (state.status !== "error" || state.code !== "site_wide_not_confirmed") {
      notifiedNotConfirmedRef.current = null;
      return;
    }
    if (notifiedNotConfirmedRef.current === state) return;
    notifiedNotConfirmedRef.current = state;
    onSiteWideNotConfirmedRef.current?.({
      reason: state.reason,
      message: state.message,
      reopen,
    });
  }, [reopen, state]);
  const [fault, setFault] = useState<{ instanceId: string; message: string } | null>(null);
  const faultSession = state.status === "ready" ? state.session : state.status === "ended" ? state.session : undefined;
  const faultMessage = faultSession && fault?.instanceId === faultSession.instanceId ? fault.message : null;

  // The frame stays where it is, at one place in the tree, once it is on screen: while the host reconnects, and after
  // the runtime refused the app, so what was typed in it is never lost (Frank, 26 Nov 2026 09:31). Only a fault the
  // frame caused, or "Open the app again", takes it away.
  const frameSession = state.status === "ready" ? state.session : state.status === "ended" ? (state.session ?? null) : null;
  let body: ReactNode;
  if (state.status === "loading") body = <Notice role="status" message="Opening the app…" />;
  else if (state.status === "error") {
    body =
      state.code === "not_found" && onRemoveMissing ? (
        <Notice role="alert" message="This app is no longer here" actionLabel="Remove" onAction={onRemoveMissing} />
      ) : state.code === "site_wide_not_confirmed" && onSiteWideNotConfirmed ? (
        <Notice
          role="alert"
          message={state.message}
          actionLabel={state.reason === "pretend_project" ? "Continue" : "Allow"}
          onAction={() =>
            onSiteWideNotConfirmed({
              reason: state.reason,
              message: state.message,
              reopen,
            })
          }
        />
      ) : (
        <Notice role="alert" message={state.message} />
      );
  }
  else if (faultMessage) body = <Notice role="alert" message={faultMessage} onReopen={reopen} />;
  else if (!frameSession) body = <Notice role="alert" message={state.status === "ended" ? state.message : "The app could not be opened."} onReopen={reopen} />;
  else {
    const host = state.status === "ready" ? state.host : null;
    const bar =
      state.status === "ended" ? (
        <FrameBar role="alert" message={state.message} onReopen={reopen} />
      ) : reconnecting ? (
        <FrameBar role="status" message="Reconnecting…" />
      ) : null;
    body = (
      <div className="relative h-full w-full">
        {bar}
        <AppFrame
          elementRef={frameElement}
          src={appFrameSrc(frameSession.src, query)}
          instanceId={frameSession.instanceId}
          title={state.app.title}
          onPort={(port) => host?.attachPort(port)}
          onFault={(kind) => {
            voiceSessionRef.current?.resolve(null);
            setVoiceSession(null);
            host?.dispose();
            setFault({ instanceId: frameSession.instanceId, message: FAULT_WORDS[kind] });
          }}
          className="h-full w-full border-0 bg-card"
        />
        {voiceSession ? (
          <AppVoiceCaptureBar
            projectId={voiceSession.projectId}
            initialMode={voiceSession.ask.mode}
            agentId={voiceSession.agentId}
            onComplete={(result) => {
              const current = voiceSession;
              setVoiceSession(null);
              current.resolve(result);
            }}
            onError={(message) => {
              const current = voiceSession;
              setVoiceSession(null);
              current.reject(new Error(message));
            }}
          />
        ) : null}
      </div>
    );
  }
  const title = state.status === "ready" || state.status === "ended" ? state.app.title : options.name;
  const hidesBar = fullScreen.on;
  const cornerSlot = useCornerPageSlot();
  const inCorner = menuInCorner && cornerSlot !== null && !fullScreen.on;
  const menu = (
    <AppPlaceMenu
      name={options.name}
      title={title}
      place={options.place}
      chat={options.chat ?? null}
      view={() => lastView.current ?? query}
      onLeave={onLeave}
      fullScreen={fullScreen}
      look={inCorner ? "corner" : "bar"}
      pane={pane}
      appProjectId={options.appProjectId ?? null}
    />
  );
  return (
    <div
      ref={root}
      className={cn("relative flex h-full min-h-0 w-full flex-col bg-background", className)}
      data-app-view={options.name}
      data-app-place={options.place}
      data-app-full-screen={fullScreen.on ? "" : undefined}
    >
      {hideChrome ? null : hidesBar && !barShown ? (
        <div aria-hidden className="absolute inset-x-0 top-0 z-20 h-3" data-app-bar-edge onPointerEnter={() => setBarShown(true)} />
      ) : null}
      {hideChrome ? null : inCorner && cornerSlot ? (
        createPortal(menu, cornerSlot)
      ) : (
        <div
          data-app-bar
          data-app-bar-shown={barShown ? "" : undefined}
          className={cn(
            "flex min-h-9 shrink-0 items-center justify-end gap-1.5 px-1.5 transition-transform duration-150 ease-out",
            newerVersion && "justify-between py-1.5 pl-2.5",
            hidesBar && "absolute inset-x-0 top-0 z-10 bg-background shadow-[var(--shadow-floating)]",
            hidesBar && !barShown && "-translate-y-full",
          )}
          onPointerLeave={hidesBar ? () => setBarShown(false) : undefined}
        >
          {newerVersion ? (
            <NoticeSurface role="status" tone="info" accent compact data-app-newer-version className="items-center py-1 pl-3 pr-1.5 [&>svg:first-child]:my-0">
              <Info aria-hidden="true" />
              <NoticeText>A newer version is ready. Save your work before you reload.</NoticeText>
              <NoticeEnd className="ml-2.5 flex items-center gap-1">
                <Button type="button" variant="outline" size="sm" className="h-7 px-3 text-xs" onClick={reopen}>Reload</Button>
                <button type="button" onClick={onDismissNewerVersion} aria-label="Dismiss" title="Dismiss" className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full [corner-shape:round] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground">
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </NoticeEnd>
            </NoticeSurface>
          ) : null}
          {menu}
        </div>
      )}
      <div className="min-h-0 flex-1">{body}</div>
    </div>
  );
}
