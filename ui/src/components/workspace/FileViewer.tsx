import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import WaveSurfer from "wavesurfer.js";
import { Plyr } from "plyr-react";
import "plyr-react/plyr.css";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import * as XLSX from "xlsx";
import mammoth from "mammoth";
import { CircleGauge, FileX, Minus, Pause, Play, Plus, RotateCcw, Volume2, VolumeX } from "lucide-react";
import { TransformComponent, TransformWrapper } from "react-zoom-pan-pinch";
import { Textarea } from "@/components/ui/textarea";
import { Slider } from "@/components/ui/slider";
import { cn } from "@/lib/utils";
import { MarkdownEditor } from "@/components/MarkdownEditor";
import CodeViewer from "@/components/workspace/CodeViewer";

interface FileViewerProps {
  content: string;
  mimeType: string;
  fileName?: string;
  editable?: boolean;
  onChange?: (next: string) => void;
  className?: string;
  /** Direct HTTP URL for media/document streaming. When provided, used instead of base64. */
  directUrl?: string;
  /** Bearer token to attach as Authorization header when fetching directUrl. */
  directUrlToken?: string;
  /** Whether to show the background VU visualiser for audio files. */
  visualiserEnabled?: boolean;
  /** When true, text-based content gets readable width constraints (max-width 60%, centred). */
  wideMode?: boolean;
}

function normalizeMime(mimeType: string): string {
  return (mimeType || "").split(";")[0].trim().toLowerCase();
}

function parseCsvRows(input: string, maxRows = 200): string[][] {
  const rows = input.split(/\r?\n/).slice(0, maxRows);
  return rows
    .filter((row) => row.length > 0)
    .map((row) => row.split(",").map((cell) => cell.trim()));
}

function isTextLikeMime(mime: string): boolean {
  return (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/javascript" ||
    mime === "application/typescript" ||
    mime === "application/xml" ||
    mime === "application/x-sh" ||
    mime === "application/x-httpd-php" ||
    mime === "application/sql" ||
    mime === "application/x-perl" ||
    mime === "application/toml" ||
    mime === "application/x-tex"
  );
}

// Code-like mimes get the syntax-highlighted CodeViewer. Markdown, plain text,
// HTML, CSV, and JSON keep their dedicated viewers above this check.
function isCodeMime(mime: string): boolean {
  return (
    mime === "application/javascript" ||
    mime === "text/javascript" ||
    mime === "application/typescript" ||
    mime === "text/x-typescript" ||
    mime === "text/x-python" ||
    mime === "text/x-shellscript" ||
    mime === "application/x-sh" ||
    mime === "application/xml" ||
    mime === "text/xml" ||
    mime === "text/css" ||
    mime === "text/x-yaml" ||
    mime === "application/yaml" ||
    mime === "application/x-yaml" ||
    mime === "text/x-toml" ||
    mime === "application/toml" ||
    mime === "application/x-httpd-php" ||
    mime === "application/sql" ||
    mime === "text/x-rustsrc" ||
    mime === "text/x-go" ||
    mime === "text/x-ruby" ||
    mime === "text/x-csharp" ||
    mime === "text/x-kotlin" ||
    mime === "text/x-swift" ||
    mime === "text/x-vue" ||
    mime === "text/x-svelte"
  );
}

function imageSrc(content: string, mime: string): string {
  if (content.startsWith("data:")) return content;
  return `data:${mime};base64,${content}`;
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds)) return "0:00";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

function AudioPlayer({
  src,
  fileName,
  directUrl,
  visualiserEnabled = true,
}: {
  src: string;
  fileName?: string;
  directUrl?: string;
  visualiserEnabled?: boolean;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const waveWrapRef = useRef<HTMLDivElement | null>(null);
  const playerDivRef = useRef<HTMLDivElement | null>(null);
  const rippleCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const bgCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const wsRef = useRef<WaveSurfer | null>(null);
  const blobUrlRef = useRef<string | null>(null);
  const rafRef = useRef<number | null>(null);
  const [bgTarget, setBgTarget] = useState<Element | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [ready, setReady] = useState(false);

  // Flash overlay refs -- direct DOM, no React state.
  const flashCircleRef = useRef<HTMLDivElement | null>(null);
  const flashPlayRef = useRef<SVGSVGElement | null>(null);
  const flashPauseRef = useRef<SVGSVGElement | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const triggerFlash = useCallback((icon: "play" | "pause") => {
    if (debounceRef.current) return;
    debounceRef.current = setTimeout(() => { debounceRef.current = null; }, 400);
    const circle = flashCircleRef.current;
    if (!circle) return;
    if (flashPlayRef.current)  flashPlayRef.current.style.display  = icon === "play"  ? "" : "none";
    if (flashPauseRef.current) flashPauseRef.current.style.display = icon === "pause" ? "" : "none";
    circle.classList.remove("plyr-flash-active", "plyr-flash-persist");
    void circle.offsetWidth;
    circle.classList.add("plyr-flash-active");
  }, []);

  useEffect(() => {
    if (!containerRef.current) return;

    let url: string;

    if (directUrl) {
      url = directUrl;
    } else {
      url = src;
      if (src.startsWith("data:")) {
        const [header, b64] = src.split(",");
        const mime = header.replace("data:", "").replace(";base64", "");
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const blob = new Blob([bytes], { type: mime });
        url = URL.createObjectURL(blob);
        blobUrlRef.current = url;
      }
    }

    const ws = WaveSurfer.create({
      container: containerRef.current,
      url,
      waveColor: "#60a5fa",
      progressColor: "#1d4ed8",
      cursorColor: "#1d4ed8",
      height: 288,
      barWidth: 4,
      barGap: 2,
      barRadius: 4,
      interact: true,
    });

    wsRef.current = ws;

    // VU meter state -- lives entirely outside React.
    let analyser: AnalyserNode | null = null;
    let freqData: Uint8Array | null = null;
    let audioCtx: AudioContext | null = null;
    // Smoothed bar heights and peak hold per bar.
    const VU_BARS = 64;
    const smoothed = new Float32Array(VU_BARS);
    const peaks = new Float32Array(VU_BARS);
    const peakHold = new Float32Array(VU_BARS); // time (ms) when peak was set

    const drawVU = () => {
      const playing = ws.isPlaying();

      // Read frequency data when playing.
      if (analyser && freqData && playing) {
        analyser.getByteFrequencyData(freqData);
        const binCount = freqData.length;
        for (let i = 0; i < VU_BARS; i++) {
          // Map bar index logarithmically across freq bins for musical feel.
          const lo = Math.floor((i / VU_BARS) * binCount);
          const hi = Math.floor(((i + 1) / VU_BARS) * binCount);
          let peak = 0;
          for (let j = lo; j < hi; j++) peak = Math.max(peak, freqData[j]);
          const target = peak / 255;
          smoothed[i] += (target - smoothed[i]) * 0.25;
          if (smoothed[i] >= peaks[i]) {
            peaks[i] = smoothed[i];
            peakHold[i] = performance.now();
          } else if (performance.now() - peakHold[i] > 600) {
            peaks[i] *= 0.93; // slow decay after hold
          }
        }
      } else {
        // Decay to zero when paused.
        for (let i = 0; i < VU_BARS; i++) {
          smoothed[i] *= 0.88;
          peaks[i] *= 0.92;
        }
      }

      const paintVU = (c: HTMLCanvasElement, x2d: CanvasRenderingContext2D, alphaScale: number) => {
        const cw = c.width;
        const ch = c.height;
        const gap = 2;
        const half = cw / 2;
        const barW = (half - gap * (VU_BARS - 1)) / VU_BARS;
        const maxBarH = ch * 1.2;
        // Align VU centre to the waveform's vertical mid-point within the canvas.
        let cy = ch / 2;
        const waveEl = waveWrapRef.current;
        if (waveEl) {
          const hostRect = c.getBoundingClientRect();
          const waveRect = waveEl.getBoundingClientRect();
          cy = waveRect.top - hostRect.top + waveRect.height / 2;
        }

        // Big pixel grid: pixelSize squares with pixelGap spacing.
        const pixelSize = 7;
        const pixelGap = 2;
        const pixelStep = pixelSize + pixelGap;

        for (let i = 0; i < VU_BARS; i++) {
          const norm = Math.min(1, smoothed[i]);
          const hue = 220 + norm * 70;
          const alpha = (0.04 + norm * 0.18) * alphaScale;
          const halfH = norm * maxBarH * 0.5;
          x2d.fillStyle = `hsla(${hue}, 85%, 65%, ${alpha.toFixed(3)})`;

          const xL = i * (barW + gap);
          const xR = cw - i * (barW + gap) - barW;

          // Draw a column of big-pixel squares centred on cy.
          for (let y = cy - halfH; y < cy + halfH; y += pixelStep) {
            // Fill the bar width with pixel-sized squares.
            for (let px = 0; px < barW; px += pixelStep) {
              x2d.fillRect(xL + px, y, pixelSize, pixelSize);
              x2d.fillRect(xR + px, y, pixelSize, pixelSize);
            }
          }
        }

        // Vertical edge fade: mask out ~18% at top and bottom using destination-in gradient.
        const fadeZone = ch * 0.18;
        const mask = x2d.createLinearGradient(0, 0, 0, ch);
        mask.addColorStop(0, "rgba(0,0,0,0)");
        mask.addColorStop(fadeZone / ch, "rgba(0,0,0,1)");
        mask.addColorStop(1 - fadeZone / ch, "rgba(0,0,0,1)");
        mask.addColorStop(1, "rgba(0,0,0,0)");
        x2d.globalCompositeOperation = "destination-in";
        x2d.fillStyle = mask;
        x2d.fillRect(0, 0, cw, ch);
        x2d.globalCompositeOperation = "source-over";
      };

      // Draw only on the fullscreen background canvas with motion-trail fade.
      const bgCanvas = bgCanvasRef.current;
      if (bgCanvas) {
        const bgCtx = bgCanvas.getContext("2d");
        if (bgCtx) {
          const bw = bgCanvas.offsetWidth;
          const bh = bgCanvas.offsetHeight;
          if (bw > 0 && bh > 0 && (bgCanvas.width !== bw || bgCanvas.height !== bh)) {
            bgCanvas.width = bw;
            bgCanvas.height = bh;
          }
          bgCtx.clearRect(0, 0, bgCanvas.width, bgCanvas.height);
          paintVU(bgCanvas, bgCtx, 1.0);
        }
      }

      rafRef.current = requestAnimationFrame(drawVU);
    };

    const unsubs = [
      ws.on("ready", () => {
        setDuration(ws.getDuration());
        setReady(true);

        // Wire up Web Audio AnalyserNode to the media element for real-time amplitude.
        try {
          audioCtx = new AudioContext();
          const source = audioCtx.createMediaElementSource(ws.getMediaElement());
          analyser = audioCtx.createAnalyser();
          analyser.fftSize = 1024;
          analyser.smoothingTimeConstant = 0.75;
          freqData = new Uint8Array(analyser.frequencyBinCount);
          source.connect(analyser);
          analyser.connect(audioCtx.destination);
        } catch {
          // AudioContext may fail in some environments -- ripples just won't appear.
        }

        rafRef.current = requestAnimationFrame(drawVU);
      }),
      ws.on("play", () => {
        setPlaying(true);
        triggerFlash("play");
        // Resume AudioContext if suspended (browser autoplay policy).
        audioCtx?.resume();
      }),
      ws.on("pause", () => {
        setPlaying(false);
        if (!ws.getDuration() || ws.getCurrentTime() < ws.getDuration()) triggerFlash("pause");
      }),
      ws.on("finish", () => { setPlaying(false); setCurrentTime(0); }),
      ws.on("timeupdate", (t) => setCurrentTime(t)),
    ];

    return () => {
      if (rafRef.current !== null) { cancelAnimationFrame(rafRef.current); rafRef.current = null; }
      unsubs.forEach((fn) => fn());
      ws.destroy();
      wsRef.current = null;
      audioCtx?.close();
      audioCtx = null;
      analyser = null;
      freqData = null;
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
      if (debounceRef.current) { clearTimeout(debounceRef.current); debounceRef.current = null; }
      setReady(false);
      setPlaying(false);
      setCurrentTime(0);
      setDuration(0);
    };
  }, [src, directUrl, triggerFlash]);

  // Find the nearest [data-vu-host] ancestor (modal), or fall back to the player div.
  useEffect(() => {
    const el = playerDivRef.current;
    if (!el) return;
    const host = el.closest("[data-viewer-host]") ?? el;
    setBgTarget(host);
  }, []);

  const togglePlay = () => wsRef.current?.playPause();

  const toggleMute = () => {
    const ws = wsRef.current;
    if (!ws) return;
    const next = !muted;
    ws.setMuted(next);
    setMuted(next);
  };

  const onVolumeChange = (value: number[]) => {
    const ws = wsRef.current;
    if (!ws) return;
    const v = value[0];
    ws.setVolume(v);
    setVolume(v);
    if (v > 0 && muted) { ws.setMuted(false); setMuted(false); }
  };

  const cycleSpeed = () => {
    const ws = wsRef.current;
    if (!ws) return;
    const idx = SPEED_OPTIONS.indexOf(speed as typeof SPEED_OPTIONS[number]);
    const next = SPEED_OPTIONS[(idx + 1) % SPEED_OPTIONS.length];
    ws.setPlaybackRate(next);
    setSpeed(next);
  };

  return (
    <div ref={playerDivRef} className="relative flex flex-col gap-6 w-full max-w-4xl px-12 py-10">
      {/* Waveform + ripple canvas + flash overlay */}
      <div ref={waveWrapRef} className="relative w-full" style={{ height: 288 }}>
          <div ref={containerRef} className="w-full rounded-xl overflow-hidden" style={{ height: 288 }} />
        {/* Flash overlay centred on the waveform */}
        <div className="plyr-flash-overlay pointer-events-none absolute inset-0 flex items-center justify-center">
          <div ref={flashCircleRef} className="plyr-flash-circle flex items-center justify-center rounded-full bg-black/60 text-white">
            <svg ref={flashPlayRef} viewBox="0 0 24 24" fill="currentColor" style={{ width: 72, height: 72, display: "none", marginLeft: 5 }}>
              <polygon points="4,2 22,12 4,22" />
            </svg>
            <svg ref={flashPauseRef} viewBox="0 0 24 24" fill="currentColor" style={{ width: 72, height: 72, display: "none" }}>
              <rect x="3" y="2" width="7" height="20" rx="1.5" />
              <rect x="14" y="2" width="7" height="20" rx="1.5" />
            </svg>
          </div>
        </div>
      </div>

      {/* Time readout -- elapsed follows the playhead, total stays right */}
      <div className="relative h-5 -mt-2 tabular-nums">
        <span
          className="absolute text-sm font-bold text-foreground transition-none"
          style={{
            left: `clamp(1.5rem, ${duration > 0 ? (currentTime / duration) * 100 : 0}%, calc(100% - 4rem))`,
            transform: "translateX(-50%)",
          }}
        >
          {formatTime(currentTime)}
        </span>
        <span className="absolute right-0 text-sm font-bold text-muted-foreground">
          {formatTime(duration)}
        </span>
      </div>

      {/* Controls: left spacer | play centre | speed + volume right */}
      <div className="flex items-center">
        <div className="flex-1" />

        <div className="flex items-center justify-center">
          <button
            type="button"
            onClick={togglePlay}
            disabled={!ready}
            className="flex h-12 w-12 items-center justify-center rounded-full bg-primary text-primary-foreground shadow hover:bg-primary/90 transition-colors cursor-pointer disabled:opacity-40"
          >
            {playing
              ? <svg viewBox="0 0 24 24" fill="currentColor" style={{ width: 20, height: 20 }}><rect x="3" y="2" width="7" height="20" rx="1.5" /><rect x="14" y="2" width="7" height="20" rx="1.5" /></svg>
              : <svg viewBox="0 0 24 24" fill="currentColor" style={{ width: 20, height: 20, marginLeft: 2 }}><polygon points="4,2 22,12 4,22" /></svg>
            }
          </button>
        </div>

        <div className="flex-1 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={cycleSpeed}
            disabled={!ready}
            className="flex items-center gap-2 rounded-lg border border-border bg-card px-3 h-10 text-sm font-medium text-foreground shadow-sm hover:bg-accent transition-colors cursor-pointer disabled:opacity-40"
          >
            <CircleGauge className="h-4 w-4 text-muted-foreground" />
            {speed === 1 ? "1×" : `${speed}×`}
          </button>

          <div className="flex items-center gap-2 rounded-lg border border-border bg-card px-3 h-10 shadow-sm">
            <button
              type="button"
              onClick={toggleMute}
              disabled={!ready}
              className="text-muted-foreground hover:text-foreground transition-colors cursor-pointer disabled:opacity-40"
            >
              {muted || volume === 0 ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
            </button>
            <div className="w-24">
              <Slider
                min={0}
                max={1}
                step={0.01}
                value={[muted ? 0 : volume]}
                onValueChange={onVolumeChange}
                disabled={!ready}
                className="w-full"
              />
            </div>
          </div>
        </div>
      </div>

      {/* Background VU canvas -- portalled into [data-viewer-host] (modal) or the player div */}
      {visualiserEnabled && bgTarget && createPortal(
        <canvas
          ref={bgCanvasRef}
          className="pointer-events-none absolute inset-0 w-full h-full"
          style={{ zIndex: 1, filter: "blur(4px)" }}
        />,
        bgTarget,
      )}
    </div>
  );
}

function VideoPlayer({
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
    <div ref={wrapperRef} className="plyr-workspace-video w-full max-w-5xl mx-auto relative">
      <Plyr key={src} source={plyrSource} options={plyrOptions} />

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
  );
}

// ---------------------------------------------------------------------------
// Authenticated binary fetch helper
// ---------------------------------------------------------------------------
async function fetchBinaryBlob(
  directUrl: string,
  directUrlToken?: string,
): Promise<string> {
  const headers: HeadersInit = directUrlToken
    ? { Authorization: `Bearer ${directUrlToken}` }
    : {};
  const r = await fetch(directUrl, { headers });
  const blob = await r.blob();
  return URL.createObjectURL(blob);
}

// ---------------------------------------------------------------------------
// PDF viewer
// ---------------------------------------------------------------------------
function PdfViewer({
  directUrl,
  directUrlToken,
  content,
  mime,
}: {
  directUrl?: string;
  directUrlToken?: string;
  content: string;
  mime: string;
}) {
  const [src, setSrc] = useState("");
  const blobUrlRef = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const revoke = () => {
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };

    const resolve = async () => {
      revoke();

      if (directUrl && !directUrlToken) {
        if (!cancelled) setSrc(directUrl);
        return;
      }

      let url: string;
      if (directUrl) {
        url = await fetchBinaryBlob(directUrl, directUrlToken);
      } else if (content) {
        const b64 = content.startsWith("data:") ? content.split(",")[1] : content;
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const blob = new Blob([bytes], { type: mime });
        url = URL.createObjectURL(blob);
      } else {
        if (!cancelled) setSrc("");
        return;
      }
      if (!cancelled) {
        blobUrlRef.current = url;
        setSrc(url);
      } else {
        URL.revokeObjectURL(url);
      }
    };

    resolve().catch(() => { if (!cancelled) setSrc(""); });

    return () => {
      cancelled = true;
      revoke();
      setSrc("");
    };
  }, [directUrl, directUrlToken, content, mime]);

  if (!src) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <span className="animate-spin h-4 w-4 border-2 border-current border-t-transparent rounded-full inline-block" />
        Loading PDF...
      </div>
    );
  }

  return (
    <iframe
      src={src}
      title="PDF preview"
      className="w-full h-full min-h-[80vh] rounded-lg"
      style={{ border: "none" }}
    />
  );
}

// ---------------------------------------------------------------------------
// XLSX / spreadsheet viewer
// ---------------------------------------------------------------------------
function XlsxViewer({
  directUrl,
  directUrlToken,
  content,
  mime,
}: {
  directUrl?: string;
  directUrlToken?: string;
  content: string;
  mime: string;
}) {
  const [html, setHtml] = useState<string | null>(null);
  const [sheets, setSheets] = useState<string[]>([]);
  const [activeSheet, setActiveSheet] = useState(0);
  const [htmlBySheet, setHtmlBySheet] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      let arrayBuffer: ArrayBuffer;
      if (directUrl) {
        const headers: HeadersInit = directUrlToken
          ? { Authorization: `Bearer ${directUrlToken}` }
          : {};
        const r = await fetch(directUrl, { headers });
        arrayBuffer = await r.arrayBuffer();
      } else {
        const b64 = content.startsWith("data:") ? content.split(",")[1] : content;
        const binary = atob(b64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        arrayBuffer = bytes.buffer;
      }

      const workbook = XLSX.read(arrayBuffer, { type: "array" });
      const sheetNames = workbook.SheetNames;
      const htmls = sheetNames.map((name) => {
        const ws = workbook.Sheets[name];
        return XLSX.utils.sheet_to_html(ws, { editable: false });
      });

      if (!cancelled) {
        setSheets(sheetNames);
        setHtmlBySheet(htmls);
        setHtml(htmls[0] ?? "");
        setActiveSheet(0);
      }
    };

    load().catch((err) => { if (!cancelled) setError(err?.message ?? "Failed to parse spreadsheet."); });

    return () => { cancelled = true; };
  }, [directUrl, directUrlToken, content, mime]);

  if (error) {
    return <div className="p-3 text-sm text-destructive">{error}</div>;
  }

  if (html === null) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <span className="animate-spin h-4 w-4 border-2 border-current border-t-transparent rounded-full inline-block" />
        Loading spreadsheet...
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full w-full overflow-hidden">
      {sheets.length > 1 && (
        <div className="flex gap-1 px-3 pt-2 pb-0 border-b border-border flex-shrink-0 overflow-x-auto">
          {sheets.map((name, i) => (
            <button
              key={name}
              type="button"
              onClick={() => { setActiveSheet(i); setHtml(htmlBySheet[i]); }}
              className={`px-3 py-1.5 text-xs rounded-t-md border-b-2 transition-colors cursor-pointer whitespace-nowrap ${
                i === activeSheet
                  ? "border-primary text-foreground font-medium"
                  : "border-transparent text-muted-foreground hover:text-foreground"
              }`}
            >
              {name}
            </button>
          ))}
        </div>
      )}
      <div className="flex-1 overflow-auto p-3">
        <div
          className="xlsx-table text-xs"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: SheetJS output, not user-controlled
          dangerouslySetInnerHTML={{ __html: html }}
        />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// DOCX viewer
// ---------------------------------------------------------------------------
function DocxViewer({
  directUrl,
  directUrlToken,
  content,
  mime,
}: {
  directUrl?: string;
  directUrlToken?: string;
  content: string;
  mime: string;
}) {
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      let arrayBuffer: ArrayBuffer;
      if (directUrl) {
        const headers: HeadersInit = directUrlToken
          ? { Authorization: `Bearer ${directUrlToken}` }
          : {};
        const r = await fetch(directUrl, { headers });
        arrayBuffer = await r.arrayBuffer();
      } else {
        const b64 = content.startsWith("data:") ? content.split(",")[1] : content;
        const binary = atob(b64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        arrayBuffer = bytes.buffer;
      }

      const result = await mammoth.convertToHtml({ arrayBuffer });
      if (!cancelled) setHtml(result.value);
    };

    load().catch((err) => { if (!cancelled) setError(err?.message ?? "Failed to parse document."); });

    return () => { cancelled = true; };
  }, [directUrl, directUrlToken, content, mime]);

  if (error) {
    return <div className="p-3 text-sm text-destructive">{error}</div>;
  }

  if (html === null) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <span className="animate-spin h-4 w-4 border-2 border-current border-t-transparent rounded-full inline-block" />
        Loading document...
      </div>
    );
  }

  return (
    <div
      className="prose prose-base dark:prose-invert max-w-none"
      // biome-ignore lint/security/noDangerouslySetInnerHtml: mammoth output from user's own file
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

export default function FileViewer({
  content,
  mimeType,
  fileName,
  editable = false,
  onChange,
  className,
  directUrl,
  directUrlToken,
  visualiserEnabled = true,
  wideMode = false,
}: FileViewerProps) {
  const mime = normalizeMime(mimeType);

  if (mime === "text/markdown") {
    if (editable) {
      return (
        <div className={cn("h-full overflow-auto p-3", className)}>
          <MarkdownEditor
            value={content}
            readOnly={false}
            onChange={(next) => onChange?.(next)}
            className="prose prose-base dark:prose-invert max-w-none min-h-[320px] focus:outline-none"
            placeholder="Start writing..."
          />
        </div>
      );
    }

    return (
      <div className={cn("h-full overflow-auto p-4", className)}>
        <div className={cn("prose prose-base dark:prose-invert", wideMode ? "max-w-[720px] mx-auto" : "max-w-none")}>
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown>
        </div>
      </div>
    );
  }

  if (mime === "text/html") {
    if (editable) {
      return (
        <Textarea
          value={content}
          onChange={(event) => onChange?.(event.target.value)}
          className={cn("h-full min-h-[320px] resize-none font-mono text-xs", className)}
        />
      );
    }

    return (
      <iframe
        // Key on content so the iframe is fully remounted on refresh/live-reload
        // rather than just having srcDoc swapped (which leaves internal JS/scroll
        // state from the previous render in place).
        key={content}
        title={fileName || "html-preview"}
        srcDoc={content}
        sandbox="allow-scripts"
        className={cn("h-[80vh] w-full bg-white", className)}
      />
    );
  }

  if (mime.startsWith("image/")) {
    if (!directUrl && !content) {
      return (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <span className="animate-spin h-4 w-4 border-2 border-current border-t-transparent rounded-full inline-block" />
          Loading image...
        </div>
      );
    }

    const src = directUrl || imageSrc(content, mime);
    const zoomBtnCls =
      "inline-flex h-7 w-7 items-center justify-center rounded-xl text-muted-foreground hover:text-foreground hover:bg-muted transition-colors cursor-pointer";
    return (
      <div
        className={cn(
          "relative flex items-center justify-center w-full h-[85vh] max-h-full overflow-hidden",
          className,
        )}
      >
        <TransformWrapper
          key={src}
          initialScale={1}
          minScale={1}
          maxScale={8}
          centerOnInit
          wheel={{ step: 0.2 }}
          doubleClick={{ mode: "zoomIn", step: 1 }}
        >
          {({ zoomIn, zoomOut, resetTransform }) => (
            <>
              <TransformComponent
                wrapperStyle={{ width: "100%", height: "100%" }}
                contentStyle={{
                  width: "100%",
                  height: "100%",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <img
                  src={src}
                  alt={fileName || "image"}
                  className="max-h-full max-w-full object-contain select-none"
                  draggable={false}
                />
              </TransformComponent>
              <div className="absolute bottom-4 right-4 z-10 flex gap-0.5 rounded-xl border border-border bg-card/80 p-1 shadow-lg backdrop-blur-sm">
                <button
                  type="button"
                  onClick={() => zoomOut()}
                  title="Zoom out"
                  className={zoomBtnCls}
                >
                  <Minus className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => resetTransform()}
                  title="Reset zoom"
                  className={zoomBtnCls}
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => zoomIn()}
                  title="Zoom in"
                  className={zoomBtnCls}
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
              </div>
            </>
          )}
        </TransformWrapper>
      </div>
    );
  }

  if (mime.startsWith("video/")) {
    return <VideoPlayer mime={mime} directUrl={directUrl} content={content} />;
  }

  if (mime.startsWith("audio/")) {
    const src = content.startsWith("data:") ? content : `data:${mime};base64,${content}`;
    return (
      <AudioPlayer src={src} fileName={fileName} directUrl={directUrl} visualiserEnabled={visualiserEnabled} />
    );
  }

  if (mime === "application/pdf") {
    return (
      <div className={cn("flex w-full h-full", className)}>
        <PdfViewer directUrl={directUrl} directUrlToken={directUrlToken} content={content} mime={mime} />
      </div>
    );
  }

  if (
    mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
    mime === "application/vnd.ms-excel"
  ) {
    return (
      <div className={cn("flex flex-col w-full h-full", className)}>
        <XlsxViewer directUrl={directUrl} directUrlToken={directUrlToken} content={content} mime={mime} />
      </div>
    );
  }

  if (
    mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    mime === "application/msword"
  ) {
    return (
      <div className={cn("w-full h-full", className)}>
        <DocxViewer directUrl={directUrl} directUrlToken={directUrlToken} content={content} mime={mime} />
      </div>
    );
  }

  if (mime === "application/json") {
    if (editable) {
      return (
        <Textarea
          value={content}
          onChange={(event) => onChange?.(event.target.value)}
          className={cn("h-full min-h-[320px] resize-none font-mono text-xs", className)}
        />
      );
    }

    return <CodeViewer content={content} mimeType={mime} fileName={fileName} className={className} />;
  }

  if (isCodeMime(mime)) {
    if (editable) {
      return (
        <Textarea
          value={content}
          onChange={(event) => onChange?.(event.target.value)}
          className={cn("h-full min-h-[320px] resize-none font-mono text-xs", className)}
        />
      );
    }

    return <CodeViewer content={content} mimeType={mime} fileName={fileName} className={className} />;
  }

  if (mime === "text/csv") {
    if (editable) {
      return (
        <Textarea
          value={content}
          onChange={(event) => onChange?.(event.target.value)}
          className={cn("h-full min-h-[320px] resize-none font-mono text-xs", className)}
        />
      );
    }

    const rows = parseCsvRows(content);
    if (rows.length === 0) {
      return <div className={cn("p-3 text-sm text-muted-foreground", className)}>No rows.</div>;
    }

    return (
      <div className={cn("overflow-auto", className)}>
        <table className="w-full border-collapse text-xs">
          <tbody>
            {rows.map((row, rowIndex) => (
              <tr key={`row-${rowIndex}`} className="border-b border-border">
                {row.map((cell, cellIndex) => (
                  <td key={`cell-${rowIndex}-${cellIndex}`} className="px-2 py-1 align-top">
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  if (isTextLikeMime(mime)) {
    if (editable) {
      return (
        <Textarea
          value={content}
          onChange={(event) => onChange?.(event.target.value)}
          className={cn("h-full min-h-[320px] resize-none font-mono text-xs", className)}
        />
      );
    }

    return (
      <div className={cn("h-full overflow-auto", wideMode && "flex justify-center")}>
        <pre className={cn("whitespace-pre-wrap p-3 font-mono text-xs", className, wideMode && "max-w-[720px] w-full")}>
          {content}
        </pre>
      </div>
    );
  }

  if (editable && isTextLikeMime(mime)) {
    return (
      <Textarea
        value={content}
        onChange={(event) => onChange?.(event.target.value)}
        className={cn("h-full min-h-[320px] resize-none font-mono text-xs", className)}
      />
    );
  }

  return (
    <div className={cn("flex flex-col items-center justify-center gap-3 w-full h-full min-h-[320px]", className)}>
      <FileX className="h-16 w-16 text-muted-foreground/40" />
      <span className="text-sm text-muted-foreground">Binary file -- download to view.</span>
    </div>
  );
}
