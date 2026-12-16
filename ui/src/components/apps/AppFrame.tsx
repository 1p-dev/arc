import { useCallback, useLayoutEffect, useRef } from "react";
import { useTheme } from "next-themes";
import { connectApp, judgeReady } from "./app-bridge-handshake";

/**
 * The only way an Arc app is framed (never `UrlPreviewPane`, whose sandbox keeps the site's origin). The attribute is
 * exactly `allow-scripts allow-downloads`: the document's origin is opaque, so the app's code never runs on the
 * origin that holds the operator's key and has no storage. The runtime sends the same policy as a header; either one
 * alone is enough, and together they are an intersection. `referrerPolicy="no-referrer"` keeps the instance's address
 * from reaching another site.
 *
 * The component owns one frame's handshake: it listens for the app's `ready`, decides with `judgeReady`, hands over
 * one port through `onPort`, and reports a fault when the frame loads a second time (a document the app navigated its
 * own frame to is not the app and never receives a port), when the frame is found not to be opaque, or when it asks
 * for a second port. The page then closes the app's connection: it closes with the frame.
 *
 * The frame's `name` carries Arc's light or dark where it opens (`appFrameName`), so the SDK paints the app in Arc's
 * theme before the page's first message (`runtime/assets/apps/sdk.js`); the page's theme messages follow from there.
 * It names the theme and nothing else: the app can read it, and nothing in the frame is told by it but the theme.
 */

export const APP_FRAME_SANDBOX = "allow-scripts allow-downloads";

/** Feature permissions delegated to the app frame (copy buttons in `__ui/chat-thread`). */
export const APP_FRAME_ALLOW = "clipboard-write";

export type AppFrameFault = "left" | "lost-sandbox" | "second-ready";

/** What the SDK reads from `window.name`, exactly, before the app's first paint; anything else is no theme. */
export const APP_FRAME_NAME_PREFIX = "player-one-app:theme=";

/** The frame's name for Arc's resolved theme, or none while it is not known (the SDK then starts from the device's). */
export function appFrameName(resolvedTheme: string | undefined): string | undefined {
  return resolvedTheme === "light" || resolvedTheme === "dark" ? `${APP_FRAME_NAME_PREFIX}${resolvedTheme}` : undefined;
}

export type AppFrameProps = {
  src: string;
  instanceId: string;
  /** The app's title, for the frame's accessible name. */
  title: string;
  onPort: (port: MessagePort) => void;
  onFault: (fault: AppFrameFault) => void;
  className?: string;
  /** Holds the iframe element, so the place can tell whether the person's focus is in this app (`useAppSession`). */
  elementRef?: { current: HTMLIFrameElement | null };
};

export function AppFrame({ src, instanceId, title, onPort, onFault, className, elementRef }: AppFrameProps) {
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const setFrame = useCallback(
    (element: HTMLIFrameElement | null) => {
      frameRef.current = element;
      if (elementRef) elementRef.current = element;
    },
    [elementRef],
  );
  const loadsRef = useRef(0);
  const latest = useRef({ onPort, onFault });
  latest.current = { onPort, onFault };
  const { resolvedTheme } = useTheme();

  // A layout effect, so the listener is in place before the frame's document can load and say ready.
  useLayoutEffect(() => {
    let accepted = false;
    let faulted = false;
    loadsRef.current = 0;
    const onMessage = (event: MessageEvent) => {
      if (faulted) return;
      const frameWindow = frameRef.current?.contentWindow ?? null;
      const verdict = judgeReady({ event, frameWindow, instanceId, accepted });
      if (verdict.kind === "refuse") {
        faulted = true;
        latest.current.onFault(verdict.reason);
        return;
      }
      if (verdict.kind !== "accept" || !frameWindow) return;
      accepted = true;
      latest.current.onPort(connectApp(frameWindow, instanceId));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [instanceId, src]);

  return (
    <iframe
      key={`${instanceId}:${src}`}
      ref={setFrame}
      title={title}
      name={appFrameName(resolvedTheme)}
      src={src}
      sandbox={APP_FRAME_SANDBOX}
      allow={APP_FRAME_ALLOW}
      referrerPolicy="no-referrer"
      className={className ?? "h-full w-full border-0 bg-background"}
      onLoad={() => {
        loadsRef.current += 1;
        // The second load is a document the app navigated its own frame to: it gets no port.
        if (loadsRef.current > 1) latest.current.onFault("left");
      }}
    />
  );
}
