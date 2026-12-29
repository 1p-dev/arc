import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import WaveSurfer from "wavesurfer.js";
import { CircleGauge, Volume2, VolumeX } from "lucide-react";
import { Slider } from "@/components/ui/slider";
import { AudioLoadFailed, AudioLoading } from "./AudioLoadState";

// Lazy-loaded by FileViewer so wavesurfer.js (~40 kB) only downloads when an
// audio file is actually opened, not as part of the workspace route chunk.

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds)) return "0:00";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

export default function AudioPlayer({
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
  const [failed, setFailed] = useState(false);
  /** How much of the file has arrived; null while the size is not known. */
  const [percent, setPercent] = useState<number | null>(null);
  /** Retry counts up, which builds the player again and so asks for the file again. */
  const [attempt, setAttempt] = useState(0);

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

    // WaveSurfer and the VU meter paint canvases, where var() does not
    // resolve, so they read the theme's triplets once here: the wave in the
    // muted text tone, progress and cursor in the primary (private-repo/1p/plans/ui-shell/
    // ruling 7; it used to be blue).
    const styles = getComputedStyle(containerRef.current);
    const mutedTone = styles.getPropertyValue("--muted-foreground").trim() || "45 2% 38%";
    const primaryTone = styles.getPropertyValue("--primary").trim() || "40 4% 14%";

    const ws = WaveSurfer.create({
      container: containerRef.current,
      url,
      waveColor: `hsl(${mutedTone})`,
      progressColor: `hsl(${primaryTone})`,
      cursorColor: `hsl(${primaryTone})`,
      height: 288,
      barWidth: 4,
      barGap: 2,
      barRadius: 4,
      interact: true,
    });

    wsRef.current = ws;

    // VU meter state -- lives entirely outside React.
    let analyser: AnalyserNode | null = null;
    let freqData: Uint8Array<ArrayBuffer> | null = null;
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
          const alpha = (0.04 + norm * 0.18) * alphaScale;
          const halfH = norm * maxBarH * 0.5;
          x2d.fillStyle = `hsl(${mutedTone} / ${alpha.toFixed(3)})`;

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
      // Without a Content-Length the player divides by zero, so only a real percentage is shown.
      ws.on("loading", (loaded) => setPercent(Number.isFinite(loaded) ? Math.min(100, Math.max(0, loaded)) : null)),
      // The download, the decoding or the browser's own player failed. Unheard, the buttons stayed grey for good.
      ws.on("error", () => setFailed(true)),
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
      setFailed(false);
      setPercent(null);
      setPlaying(false);
      setCurrentTime(0);
      setDuration(0);
    };
  }, [src, directUrl, triggerFlash, attempt]);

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
    <div
      ref={playerDivRef}
      className="relative flex flex-col gap-6 w-full max-w-4xl px-12 py-10 [container-name:audio-player] [container-type:inline-size]"
    >
      {/* Waveform + ripple canvas + flash overlay */}
      <div ref={waveWrapRef} className="relative w-full" style={{ height: 288 }}>
        {/* Out of sight once failed: a file can fail after its wave is drawn, and the message takes the wave's place. */}
        <div ref={containerRef} className={`w-full rounded-xl overflow-hidden ${failed ? "invisible" : ""}`} style={{ height: 288 }} />
        {failed ? (
          <AudioLoadFailed onRetry={() => setAttempt((n) => n + 1)} />
        ) : ready ? null : (
          <AudioLoading percent={percent} />
        )}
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

      {/* Controls: stacked and centred when narrow; left spacer | play centre | speed + volume right when wide */}
      <div className="flex flex-col items-center gap-3 [@container_audio-player_(min-width:36rem)]:flex-row [@container_audio-player_(min-width:36rem)]:gap-0">
        <div className="hidden [@container_audio-player_(min-width:36rem)]:block [@container_audio-player_(min-width:36rem)]:flex-1" />

        <div className="flex items-center justify-center">
          <button
            type="button"
            onClick={togglePlay}
            disabled={!ready}
            className="flex h-12 w-12 items-center justify-center rounded-full bg-primary text-primary-foreground shadow hover:bg-primary/90 transition-colors cursor-pointer disabled:pointer-events-none disabled:opacity-40"
          >
            {playing
              ? <svg viewBox="0 0 24 24" fill="currentColor" style={{ width: 20, height: 20 }}><rect x="3" y="2" width="7" height="20" rx="1.5" /><rect x="14" y="2" width="7" height="20" rx="1.5" /></svg>
              : <svg viewBox="0 0 24 24" fill="currentColor" style={{ width: 20, height: 20, marginLeft: 2 }}><polygon points="4,2 22,12 4,22" /></svg>
            }
          </button>
        </div>

        <div className="flex items-center justify-center gap-2 [@container_audio-player_(min-width:36rem)]:flex-1 [@container_audio-player_(min-width:36rem)]:justify-end">
          <button
            type="button"
            onClick={cycleSpeed}
            disabled={!ready}
            className="flex items-center gap-2 rounded-lg border border-border bg-card px-3 h-10 text-sm font-medium text-foreground shadow-sm hover:bg-accent transition-colors cursor-pointer disabled:pointer-events-none disabled:opacity-40"
          >
            <CircleGauge className="h-4 w-4 text-muted-foreground" />
            {speed === 1 ? "1×" : `${speed}×`}
          </button>

          <div
            data-disabled={ready ? undefined : ""}
            className="flex items-center gap-2 rounded-lg border border-border bg-card px-3 h-10 shadow-sm data-[disabled]:pointer-events-none data-[disabled]:opacity-40"
          >
            <button
              type="button"
              onClick={toggleMute}
              disabled={!ready}
              className="text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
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
