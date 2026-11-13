/* eslint-disable react-refresh/only-export-components */
/**
 * Persistent HTML5 audio controls for operator recordings and assistant voice replies.
 *
 * Used in two directions:
 *  - **Operator voice attachments** (AudioMessagePart) use the same compact
 *    controls beneath the ordinary user transcript bubble.
 *  - **Assistant inline TTS replies** (`audio_say` via InlineWorkspaceMedia)
 *    use a compact speaker button, with the native controls behind an inline
 *    disclosure. Spoken text is rendered as ordinary message text.
 *
 * **Persistent audio elements**: the actual `<audio>` DOM node lives in a
 * module-level cache keyed by src, NOT in React's tree. Assistant-ui's
 * runtime rebuilds the message list on every state change (verified via
 * the audio-debug traces -- every audio unmounts + remounts + reloads on
 * every new message). React reconciliation can't preserve a DOM node
 * across an unmount, but DOM nodes themselves can live independently.
 *
 * On mount we attach the cached audio element (or create it on first sight)
 * before the browser paints. On unmount we detach it from the DOM but keep the
 * element alive in the cache. The next mount with the same src re-attaches the
 * same node, preserving its loaded media, currentTime, and play state. No
 * browser reload, no loadstart cascade, and no empty control slot after paint.
 */

import { forwardRef, memo, useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { ChevronRight, Loader2, Volume2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  AUDIO_PLAYBACK_RATES,
  readAudioPlaybackRate,
  rememberAudioPlaybackRate,
  subscribeAudioPlaybackRate,
} from "@/lib/audio-playback-rate";
import { bumpRender, isRenderDebugEnabled } from "@/lib/render-debug";
import { cn } from "@/lib/utils";

/** Per-src cache of <audio> DOM nodes. Lives for the page session.
 *  Persists across React unmount/remount cycles so the browser only
 *  loads each audio file once. */
const audioElementCache = new Map<string, HTMLAudioElement>();
const AUDIO_OUTPUT_PRIME_SECONDS = 0.25;
const AUDIO_CONTEXT_SUSPEND_DELAY_MS = 1_000;
const PLAYBACK_RATES = AUDIO_PLAYBACK_RATES;

function formatPlaybackRate(rate: number): string {
  return `${rate}×`;
}

type PendingAudioPrime = {
  cancelled: boolean;
  source: AudioBufferSourceNode | null;
};

const pendingAudioPrimes = new Map<HTMLAudioElement, PendingAudioPrime>();
let sharedAudioContext: AudioContext | null = null;
let audioContextSuspendTimer: number | null = null;

function getSharedAudioContext(): AudioContext | null {
  try {
    const AudioContextClass = window.AudioContext
      ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextClass) return null;
    if (!sharedAudioContext || sharedAudioContext.state === "closed") {
      sharedAudioContext = new AudioContextClass({ latencyHint: "interactive" });
    }
    return sharedAudioContext;
  } catch {
    return null;
  }
}

function scheduleAudioContextSuspend(context: AudioContext): void {
  if (audioContextSuspendTimer !== null) window.clearTimeout(audioContextSuspendTimer);
  audioContextSuspendTimer = window.setTimeout(() => {
    audioContextSuspendTimer = null;
    if (pendingAudioPrimes.size === 0 && context.state === "running") {
      void context.suspend().catch(() => { /* best-effort resource release */ });
    }
  }, AUDIO_CONTEXT_SUSPEND_DELAY_MS);
}

export function cancelPendingAudioPlayback(el: HTMLAudioElement): boolean {
  const pending = pendingAudioPrimes.get(el);
  if (!pending) return false;
  pending.cancelled = true;
  pendingAudioPrimes.delete(el);
  try { pending.source?.stop(); } catch { /* source may already have ended */ }
  return true;
}

/**
 * Render a short zeroed buffer before starting the media element. This opens a
 * sleeping OS audio endpoint before the clip's first spoken sample reaches it.
 * If Web Audio cannot start (for example because of autoplay policy), preserve
 * the existing behaviour by falling back to HTMLMediaElement.play().
 */
export async function playAudioWithOutputPrime(el: HTMLAudioElement): Promise<void> {
  cancelPendingAudioPlayback(el);
  const pending: PendingAudioPrime = { cancelled: false, source: null };
  pendingAudioPrimes.set(el, pending);

  const context = getSharedAudioContext();
  try {
    if (context) {
      try {
        if (audioContextSuspendTimer !== null) {
          window.clearTimeout(audioContextSuspendTimer);
          audioContextSuspendTimer = null;
        }
        if (context.state === "suspended") await context.resume();
        if (context.state === "running" && !pending.cancelled) {
          const frameCount = Math.ceil(context.sampleRate * AUDIO_OUTPUT_PRIME_SECONDS);
          const source = context.createBufferSource();
          source.buffer = context.createBuffer(1, frameCount, context.sampleRate);
          source.connect(context.destination);
          pending.source = source;
          await new Promise<void>((resolve) => {
            source.onended = () => resolve();
            source.start();
          });
        }
      } catch {
        // Direct media playback below retains the old path when priming fails.
      }
    }

    if (pendingAudioPrimes.get(el) === pending) pendingAudioPrimes.delete(el);
    if (pending.cancelled) return;
    await el.play();
  } finally {
    if (pendingAudioPrimes.get(el) === pending) pendingAudioPrimes.delete(el);
    if (context) scheduleAudioContextSuspend(context);
  }
}

/** Look up (or create) the persistent audio element for this src. */
export function getOrCreatePersistentAudio(src: string): HTMLAudioElement {
  let el = audioElementCache.get(src);
  if (!el) {
    el = document.createElement("audio");
    el.controls = true;
    el.preload = "metadata";
    // The remembered speed, as the default too, so loading the source keeps it.
    const rate = readAudioPlaybackRate();
    el.defaultPlaybackRate = rate;
    el.playbackRate = rate;
    el.src = src;
    audioElementCache.set(src, el);
    // A speed picked from the native controls' menu is remembered as well.
    el.addEventListener("ratechange", () => setPlaybackRateForAllAudio(el!.playbackRate));

    if (isRenderDebugEnabled()) {
      const label = src.split("/").pop()?.split("?")[0] ?? src;
      el.addEventListener("loadstart", () => console.log(`[audio-debug] loadstart  ${label}`));
      el.addEventListener("emptied", () => console.log(`[audio-debug] emptied    ${label}`));
      el.addEventListener("loadeddata", () => console.log(`[audio-debug] loadeddata ${label}  dur=${el!.duration.toFixed(1)}s`));
      console.log(`[audio-debug] CREATE    ${label}`);
    }
  }
  // Re-apply presentation for cached nodes too, including after hot reloads.
  el.className = "compact-chat-audio block h-11 w-full min-w-0 bg-transparent";
  el.style.borderRadius = "0";
  return el;
}

/** Set while the remembered rate is being applied: each element's own
 *  `ratechange` (synchronous in some engines, and fired for
 *  `defaultPlaybackRate` too) would otherwise apply it again, without end. */
let applyingPlaybackRate = false;

/** Plays every chat clip at `rate`, the ones already loaded and the ones to
 *  come, and remembers it in this browser. */
function setPlaybackRateForAllAudio(rate: number): void {
  if (applyingPlaybackRate || !rememberAudioPlaybackRate(rate)) return;
  applyingPlaybackRate = true;
  try {
    for (const el of audioElementCache.values()) {
      if (el.playbackRate !== rate) el.playbackRate = rate;
      if (el.defaultPlaybackRate !== rate) el.defaultPlaybackRate = rate;
    }
  } finally {
    applyingPlaybackRate = false;
  }
}

// A speed chosen in Chat settings › All chats › Messages reaches the clips already loaded.
subscribeAudioPlaybackRate(setPlaybackRateForAllAudio);

/** Attach the cached audio element to the given container span. Returns
 *  a cleanup function that detaches but does NOT destroy the element. */
function useAttachPersistentAudio(containerRef: React.RefObject<HTMLSpanElement>, src?: string): void {
  useLayoutEffect(() => {
    if (!src) return;
    const container = containerRef.current;
    if (!container) return;
    const el = getOrCreatePersistentAudio(src);
    container.appendChild(el);
    if (isRenderDebugEnabled()) {
      const label = src.split("/").pop()?.split("?")[0] ?? src;
      console.log(`[audio-debug] ATTACH    ${label}`);
    }
    return () => {
      if (el.parentElement === container) {
        container.removeChild(el);
      }
      if (isRenderDebugEnabled()) {
        const label = src.split("/").pop()?.split("?")[0] ?? src;
        console.log(`[audio-debug] DETACH    ${label}  (kept in cache)`);
      }
    };
  }, [containerRef, src]);
}

type CompactAudioVariant = "operator" | "assistant";

interface CompactAudioProps {
  /** Omitted while a workspace URL is being signed. The frame stays mounted. */
  src?: string;
  caption?: string;
  variant?: CompactAudioVariant;
  pendingTranscription?: boolean;
}

export const CompactAudio = memo(forwardRef<HTMLAudioElement, CompactAudioProps>(
  function CompactAudio({ src, variant = "operator", pendingTranscription = false }, ref) {
    bumpRender("CompactAudio");

    const containerRef = useRef<HTMLSpanElement>(null);
    const controlsId = useId();
    const [controlsOpen, setControlsOpen] = useState(false);
    const [playingSrc, setPlayingSrc] = useState<string | null>(null);
    const [playbackRate, setPlaybackRate] = useState(1);
    useAttachPersistentAudio(containerRef, src);

    useLayoutEffect(() => {
      if (!src) return;
      const el = getOrCreatePersistentAudio(src);
      const handlePlay = () => setPlayingSrc(src);
      const handleStop = () => {
        setPlayingSrc((current) => current === src ? null : current);
      };
      const handleRateChange = () => setPlaybackRate(el.playbackRate);
      el.addEventListener("play", handlePlay);
      el.addEventListener("pause", handleStop);
      el.addEventListener("ended", handleStop);
      el.addEventListener("ratechange", handleRateChange);
      if (!el.paused && !el.ended) handlePlay();
      handleRateChange();
      return () => {
        el.removeEventListener("play", handlePlay);
        el.removeEventListener("pause", handleStop);
        el.removeEventListener("ended", handleStop);
        el.removeEventListener("ratechange", handleRateChange);
      };
    }, [src]);

    const isPlaying = Boolean(src && playingSrc === src);
    const togglePlayback = useCallback(() => {
      if (!src) return;
      const el = getOrCreatePersistentAudio(src);
      if (!el.paused && !el.ended) {
        el.pause();
        return;
      }

      for (const other of audioElementCache.values()) {
        if (other === el) continue;
        cancelPendingAudioPlayback(other);
        if (!other.paused) other.pause();
      }
      if (el.ended) {
        try { el.currentTime = 0; } catch { /* media may not be seekable yet */ }
      }
      if (cancelPendingAudioPlayback(el)) return;
      void playAudioWithOutputPrime(el).catch(() => setPlayingSrc(null));
    }, [src]);

    const cyclePlaybackRate = useCallback(() => {
      if (!src) return;
      const el = getOrCreatePersistentAudio(src);
      const nextRate = PLAYBACK_RATES.find((rate) => rate > el.playbackRate + Number.EPSILON)
        ?? PLAYBACK_RATES[0];
      setPlaybackRateForAllAudio(nextRate);
      setPlaybackRate(nextRate);
    }, [src]);

    // Forwarded refs receive the canonical cached audio element, rather than
    // the empty React-owned container span.
    useLayoutEffect(() => {
      const el = src ? audioElementCache.get(src) ?? null : null;
      if (typeof ref === "function") ref(el);
      else if (ref) (ref as React.MutableRefObject<HTMLAudioElement | null>).current = el;

      return () => {
        if (typeof ref === "function") ref(null);
        else if (ref && (ref as React.MutableRefObject<HTMLAudioElement | null>).current === el) {
          (ref as React.MutableRefObject<HTMLAudioElement | null>).current = null;
        }
      };
    }, [ref, src]);

    const subject = variant === "operator" ? "voice recording" : "voice reply";
    const playbackLabel = `${isPlaying ? "Pause" : "Play"} ${subject}`;
    return (
      <span
        className={cn(
          "not-prose my-1 inline-flex w-full align-middle items-center gap-1 rounded-xl bg-muted/40 py-0 ring-1 ring-inset ring-border transition-[max-width] duration-200 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
          controlsOpen
            ? "min-w-[350px] max-w-[416px]"
            : pendingTranscription
              ? "max-w-[142px]"
              : "max-w-[94px]",
        )}
        role="group"
        aria-label={subject}
        aria-busy={pendingTranscription || !src ? true : undefined}
      >
        {!controlsOpen && (
          <Button
            type="button"
            size="icon"
            variant={isPlaying ? "secondary" : "ghost"}
            className={cn(
              "h-11 w-11 shrink-0 [&_svg]:size-5",
              isPlaying && "voice-playback-active",
            )}
            disabled={!src}
            aria-label={playbackLabel}
            aria-pressed={isPlaying}
            title={playbackLabel}
            onClick={togglePlayback}
          >
            <Volume2 aria-hidden="true" />
          </Button>
        )}
        <span
          id={controlsId}
          ref={containerRef}
          className={cn(
            "h-11 min-w-0 flex-1 overflow-hidden bg-transparent",
            controlsOpen
              ? "block animate-in fade-in-0 slide-in-from-left-4 duration-200 [animation-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:animate-none"
              : "hidden",
          )}
          aria-hidden={!controlsOpen}
        />
        {pendingTranscription && (
          <span
            className="flex h-11 w-11 shrink-0 items-center justify-center text-muted-foreground"
            role="status"
            aria-label="Transcribing voice recording"
          >
            <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
          </span>
        )}
        {controlsOpen && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-11 min-w-11 shrink-0 px-2 text-xs tabular-nums"
            disabled={!src}
            aria-label={`Playback speed ${formatPlaybackRate(playbackRate)}`}
            title={`Playback speed: ${formatPlaybackRate(playbackRate)}`}
            onClick={cyclePlaybackRate}
          >
            {formatPlaybackRate(playbackRate)}
          </Button>
        )}
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="h-11 w-11 shrink-0 [&_svg]:size-5"
          disabled={!src}
          aria-label={controlsOpen ? "Hide playback controls" : "Show playback controls"}
          aria-expanded={controlsOpen}
          aria-controls={controlsId}
          title={controlsOpen ? "Hide playback controls" : "Show playback controls"}
          onClick={() => setControlsOpen((open) => !open)}
        >
          <ChevronRight
            aria-hidden="true"
            className={cn(
              "transition-transform duration-200 motion-reduce:transition-none",
              controlsOpen && "rotate-180",
            )}
          />
        </Button>
      </span>
    );
  },
));

interface AudioMessagePartProps {
  url?: string;
  /** Retained for callers migrating from the former captioned player. */
  caption?: string;
  pendingTranscription?: boolean;
}

/** Operator voice attachment renderer, a thin wrapper around CompactAudio
 *  pinned to the operator variant. */
export function AudioMessagePart({ url, caption, pendingTranscription }: AudioMessagePartProps) {
  return (
    <CompactAudio
      src={url}
      caption={caption}
      variant="operator"
      pendingTranscription={pendingTranscription}
    />
  );
}
