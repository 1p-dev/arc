/* eslint-disable react-refresh/only-export-components */
/**
 * Persistent HTML5 audio controls for operator notes and assistant voice replies.
 *
 * Used in two directions:
 *  - **Operator voice attachments** (AudioMessagePart) -- transcript from
 *    Groq Whisper renders as the caption, dark zinc tab.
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
import { ChevronDown, Volume2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { bumpRender, isRenderDebugEnabled } from "@/lib/render-debug";
import { cn } from "@/lib/utils";

/** Per-src cache of <audio> DOM nodes. Lives for the page session.
 *  Persists across React unmount/remount cycles so the browser only
 *  loads each audio file once. */
const audioElementCache = new Map<string, HTMLAudioElement>();
const AUDIO_OUTPUT_PRIME_SECONDS = 0.25;
const AUDIO_CONTEXT_SUSPEND_DELAY_MS = 1_000;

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
    el.src = src;
    el.className = "block w-full h-10";
    el.style.borderRadius = "0";
    audioElementCache.set(src, el);

    if (isRenderDebugEnabled()) {
      const label = src.split("/").pop()?.split("?")[0] ?? src;
      el.addEventListener("loadstart", () => console.log(`[audio-debug] loadstart  ${label}`));
      el.addEventListener("emptied", () => console.log(`[audio-debug] emptied    ${label}`));
      el.addEventListener("loadeddata", () => console.log(`[audio-debug] loadeddata ${label}  dur=${el!.duration.toFixed(1)}s`));
      console.log(`[audio-debug] CREATE    ${label}`);
    }
  }
  return el;
}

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
}

export const CompactAudio = memo(forwardRef<HTMLAudioElement, CompactAudioProps>(
  function CompactAudio({ src, caption, variant = "operator" }, ref) {
    bumpRender("CompactAudio");

    const containerRef = useRef<HTMLSpanElement>(null);
    const controlsId = useId();
    const [controlsOpen, setControlsOpen] = useState(false);
    const [playingSrc, setPlayingSrc] = useState<string | null>(null);
    useAttachPersistentAudio(containerRef, src);

    useLayoutEffect(() => {
      if (variant !== "assistant" || !src) return;
      const el = getOrCreatePersistentAudio(src);
      const handlePlay = () => setPlayingSrc(src);
      const handleStop = () => {
        setPlayingSrc((current) => current === src ? null : current);
      };
      el.addEventListener("play", handlePlay);
      el.addEventListener("pause", handleStop);
      el.addEventListener("ended", handleStop);
      if (!el.paused && !el.ended) handlePlay();
      return () => {
        el.removeEventListener("play", handlePlay);
        el.removeEventListener("pause", handleStop);
        el.removeEventListener("ended", handleStop);
      };
    }, [src, variant]);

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

    if (variant === "assistant") {
      return (
        <span
          className={cn(
            "not-prose my-1 inline-flex max-w-full flex-wrap items-center gap-x-1 gap-y-1 rounded-xl border border-border bg-muted/40 py-0",
            controlsOpen && "w-full max-w-[320px]",
          )}
          role="group"
          aria-label="voice reply"
          aria-busy={src ? undefined : true}
        >
          <Button
            type="button"
            size="icon"
            variant={isPlaying ? "secondary" : "ghost"}
            className={cn(
              "h-11 w-11 shrink-0 [&_svg]:size-5",
              isPlaying && "voice-playback-active",
            )}
            disabled={!src}
            aria-label={isPlaying ? "Pause voice reply" : "Play voice reply"}
            aria-pressed={isPlaying}
            title={isPlaying ? "Pause voice reply" : "Play voice reply"}
            onClick={togglePlayback}
          >
            <Volume2 aria-hidden="true" />
          </Button>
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
            <ChevronDown
              aria-hidden="true"
              className={cn(controlsOpen && "rotate-180")}
            />
          </Button>
          <span
            id={controlsId}
            ref={containerRef}
            className={cn(
              "h-10 w-full basis-full overflow-hidden rounded-xl bg-zinc-100 dark:bg-zinc-800",
              controlsOpen ? "block" : "hidden",
            )}
            aria-hidden={!controlsOpen}
          />
        </span>
      );
    }

    const audioSlot = (
      <span
        ref={containerRef}
        className="block h-10 w-full bg-zinc-100 dark:bg-zinc-800"
        aria-label={src ? undefined : "loading audio"}
        aria-busy={src ? undefined : true}
      />
    );

    if (!caption) {
      return (
        <span className="not-prose my-1 block h-10 min-w-[260px] max-w-[320px] overflow-hidden rounded-xl">
          {audioSlot}
        </span>
      );
    }

    const transcript = (
      <span
        className="block bg-zinc-900 px-3 py-2 text-xs italic leading-snug !text-white dark:bg-zinc-800"
      >
        {caption}
      </span>
    );

    return (
      // We use spans (not figure/figcaption) because the assistant's audio
      // markdown can render inside a ReactMarkdown <p>, and <figure>/<div>
      // as a descendant of <p> trips React's validateDOMNesting warning
      // (which can cause hydration mismatches and silent remounts).
      //
      // bg-zinc-100 matches Chrome's native <audio controls> panel colour
      // so the rounded pill doesn't show a silhouette against a different-
      // coloured frame; dark mode mirrors with zinc-800.
      <span
        className="not-prose my-3 block w-full min-w-[260px] max-w-[320px] overflow-hidden rounded-xl bg-zinc-100 dark:bg-zinc-800"
        role="group"
        aria-label="audio with transcript"
        aria-busy={src ? undefined : true}
      >
        {audioSlot}
        {transcript}
      </span>
    );
  },
));

interface AudioMessagePartProps {
  url: string;
  /** Optional transcript / label rendered as a dark caption tab beneath the player. */
  caption?: string;
}

/** Operator voice attachment renderer -- thin wrapper around CompactAudio
 *  pinned to the operator variant. */
export function AudioMessagePart({ url, caption }: AudioMessagePartProps) {
  return <CompactAudio src={url} caption={caption} variant="operator" />;
}
