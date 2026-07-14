/* eslint-disable react-refresh/only-export-components */
/**
 * Compact native HTML5 audio bubble + optional dark caption tab.
 *
 * Used in two directions:
 *  - **Operator voice attachments** (AudioMessagePart) -- transcript from
 *    Groq Whisper renders as the caption, dark zinc tab.
 *  - **Assistant inline TTS replies** (`audio_say` via InlineWorkspaceMedia)
 *    -- spoken text renders at normal body size above the controls, with a
 *    blue/indigo background so the two sides are visibly distinct.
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

import { forwardRef, memo, useLayoutEffect, useRef } from "react";
import { bumpRender, isRenderDebugEnabled } from "@/lib/render-debug";

/** Per-src cache of <audio> DOM nodes. Lives for the page session.
 *  Persists across React unmount/remount cycles so the browser only
 *  loads each audio file once. */
const audioElementCache = new Map<string, HTMLAudioElement>();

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

// `!text-white` (Tailwind 3 important modifier) overrides the Typography
// plugin's prose figcaption color (zinc-500-ish) when the assistant's audio
// renders inside a `prose` markdown wrapper. not-prose on the figure should
// be enough but the important flag is belt-and-braces.
const CAPTION_VARIANT_CLASS: Record<CompactAudioVariant, string> = {
  operator: "bg-zinc-900 !text-white dark:bg-zinc-800",
  assistant: "bg-indigo-900 !text-white dark:bg-indigo-950",
};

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
    useAttachPersistentAudio(containerRef, src);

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
        className={`block px-3 ${
          variant === "assistant"
            ? "py-2.5 text-base font-normal leading-relaxed"
            : "py-2 text-xs italic leading-snug"
        } ${CAPTION_VARIANT_CLASS[variant]}`}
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
        {variant === "assistant" ? transcript : audioSlot}
        {variant === "assistant" ? audioSlot : transcript}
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
