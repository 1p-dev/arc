import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Plyr } from "plyr-react";
import "plyr-react/plyr.css";
// Plyr fetches its icon sprite from cdn.plyr.io by default, and the control
// UI's CSP (connect-src 'self') blocks that, leaving every control button
// blank. This is plyr 3.8.4's own dist/plyr.svg, served from the bundle. It
// must stay a file: at 5.7 kB it is over Vite's 4 kB inline limit, and a
// data: URL would be blocked by the same connect-src.
import plyrIconUrl from "./plyr-icons.svg?url";

// Lazy-loaded by FileViewer so plyr (~280 kB) + its CSS only download when a
// video file is actually opened, not as part of the workspace route chunk.

export default function VideoPlayer({
  mime,
  directUrl,
  content,
}: {
  mime: string;
  directUrl?: string;
  content: string;
}) {
  const blobUrlRef = useRef<string | null>(null);
  const [src, setSrc] = useState<string>("");
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const flashCircleRef = useRef<HTMLDivElement | null>(null);
  const flashPlayRef = useRef<SVGSVGElement | null>(null);
  const flashPauseRef = useRef<SVGSVGElement | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hideRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const videoCleanupRef = useRef<(() => void) | null>(null);
  // No React state for flash -- all toggling is via direct DOM to avoid re-rendering Plyr.

  // Trigger flash via direct DOM manipulation -- no React state change, so Plyr never re-renders.
  const triggerFlash = useCallback((icon: "play" | "pause") => {
    if (debounceRef.current) return;
    debounceRef.current = setTimeout(() => { debounceRef.current = null; }, 400);

    const circle = flashCircleRef.current;
    if (!circle) return;

    // Show the right icon.
    if (flashPlayRef.current)  flashPlayRef.current.style.display  = icon === "play"  ? "" : "none";
    if (flashPauseRef.current) flashPauseRef.current.style.display = icon === "pause" ? "" : "none";

    // Force-restart the animation by removing and re-adding the class.
    circle.classList.remove("plyr-flash-active");
    // Void reflow to ensure the class removal is applied before re-adding.
    void circle.offsetWidth;
    circle.classList.add("plyr-flash-active");
  }, []);

  // Attach native video element play/pause events -- reliable regardless of Plyr internals.
  useEffect(() => {
    if (!src) return;
    let videoEl: HTMLVideoElement | null = null;
    const interval = setInterval(() => {
      videoEl = wrapperRef.current?.querySelector("video") ?? null;
      if (!videoEl) return;
      clearInterval(interval);

      const onPlay = () => triggerFlash("play");
      const onPause = () => { if (!videoEl!.ended) triggerFlash("pause"); };
      videoEl.addEventListener("play", onPlay);
      videoEl.addEventListener("pause", onPause);

      videoCleanupRef.current = () => {
        videoEl?.removeEventListener("play", onPlay);
        videoEl?.removeEventListener("pause", onPause);
      };
    }, 50);

    // Spacebar play/pause -- document-level so it works without clicking the player first.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== "Space") return;
      const tag = (e.target as HTMLElement).tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (e.target as HTMLElement).isContentEditable) return;
      e.preventDefault();
      const v = wrapperRef.current?.querySelector("video");
      if (!v) return;
      if (v.paused) v.play(); else v.pause();
    };
    document.addEventListener("keydown", onKeyDown);

    return () => {
      clearInterval(interval);
      document.removeEventListener("keydown", onKeyDown);
      videoCleanupRef.current?.();
      videoCleanupRef.current = null;
      if (debounceRef.current) { clearTimeout(debounceRef.current); debounceRef.current = null; }
      if (hideRef.current) { clearTimeout(hideRef.current); hideRef.current = null; }
    };
  }, [src, triggerFlash]);

  useEffect(() => {
    const revoke = () => {
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };

    if (directUrl) {
      revoke();
      setSrc(directUrl);
      return revoke;
    }

    if (content) {
      revoke();
      const b64 = content.startsWith("data:") ? content.split(",")[1] : content;
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const blob = new Blob([bytes], { type: mime });
      const url = URL.createObjectURL(blob);
      blobUrlRef.current = url;
      setSrc(url);
      return revoke;
    }

    return revoke;
  }, [directUrl, content, mime]);

  // Stabilise Plyr props -- inline literals re-init the player and re-fetch
  // the video on every parent render (e.g. workspace syncRevision bumps).
  const plyrSource = useMemo(
    () => ({ type: "video" as const, sources: [{ src, type: mime || "video/mp4" }] }),
    [src, mime],
  );
  const plyrOptions = useMemo(
    () => ({
      controls: [
        "play-large",
        "play",
        "progress",
        "current-time",
        "mute",
        "volume",
        "captions",
        "settings",
        "fullscreen",
      ],
      settings: ["speed", "quality"],
      speed: { selected: 1, options: [0.5, 0.75, 1, 1.25, 1.5, 2] },
      ratio: "16:9",
      iconUrl: plyrIconUrl,
    }),
    [],
  );

  if (!src) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <span className="animate-spin h-4 w-4 border-2 border-current border-t-transparent rounded-full inline-block" />
        Loading video...
      </div>
    );
  }

  return (
    <div className="flex h-full w-full items-center justify-center p-4">
      <div ref={wrapperRef} className="plyr-workspace-video w-full max-w-5xl mx-auto relative">
        {/* The key sits on a div React owns, not on <Plyr>: Plyr moves React's
            <video> into its own wrapper, so remounting <Plyr> itself (a new
            signed URL on every refresh, or a hot reload) makes React remove the
            <video> from a parent it no longer has, and throw. */}
        <div key={src}>
          <Plyr source={plyrSource} options={plyrOptions} />
        </div>

        {/* YouTube-style play/pause flash overlay -- always mounted, animated via CSS class toggle. */}
        <div className="plyr-flash-overlay pointer-events-none absolute inset-0 flex items-center justify-center">
          <div ref={flashCircleRef} className="plyr-flash-circle flex items-center justify-center rounded-full bg-black/60 text-white">
            {/* Solid play triangle -- wide/fat for bold look */}
            <svg ref={flashPlayRef} viewBox="0 0 24 24" fill="currentColor" style={{ width: 72, height: 72, display: "none", marginLeft: 5 }}>
              <polygon points="4,2 22,12 4,22" />
            </svg>
            {/* Solid pause bars -- thick bars for bold look */}
            <svg ref={flashPauseRef} viewBox="0 0 24 24" fill="currentColor" style={{ width: 72, height: 72, display: "none" }}>
              <rect x="3" y="2" width="7" height="20" rx="1.5" />
              <rect x="14" y="2" width="7" height="20" rx="1.5" />
            </svg>
          </div>
        </div>
      </div>
    </div>
  );
}
