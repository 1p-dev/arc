/**
 * Compact native HTML5 audio bubble + optional dark caption tab.
 *
 * Used in two directions:
 *  - **Operator voice attachments** (AudioMessagePart) -- transcript from
 *    Groq Whisper renders as the caption, dark zinc tab.
 *  - **Assistant inline TTS replies** (`audio_say` via InlineWorkspaceMedia)
 *    -- spoken text renders as the caption, blue/indigo tab so the two
 *    sides are visibly distinct.
 *
 * **Persistent audio elements**: the actual `<audio>` DOM node lives in a
 * module-level cache keyed by src, NOT in React's tree. Assistant-ui's
 * runtime rebuilds the message list on every state change (verified via
 * the audio-debug traces -- every audio unmounts + remounts + reloads on
 * every new message). React reconciliation can't preserve a DOM node
 * across an unmount, but DOM nodes themselves can live independently.
 *
 * On mount we attach the cached audio element (or create it on first
 * sight). On unmount we detach it from the DOM but keep the element
 * alive in the cache -- the next mount with the same src re-attaches
 * the same node, preserving its loaded media, currentTime, and play
 * state. No browser reload, no loadstart cascade.
 */

import { forwardRef, memo, useEffect, useRef } from "react";
import { bumpRender, isRenderDebugEnabled } from "@/lib/render-debug";

/** Per-src cache of <audio> DOM nodes. Lives for the page session.
 *  Persists across React unmount/remount cycles so the browser only
 *  loads each audio file once. */
const audioElementCache = new Map<string, HTMLAudioElement>();

/** Look up (or create) the persistent audio element for this src. */
export function getOrCreatePersistentAudio(src: string, opts?: { autoplay?: boolean }): HTMLAudioElement {
  let el = audioElementCache.get(src);
  if (!el) {
    el = document.createElement("audio");
    el.controls = true;
    el.preload = "metadata";
    el.src = src;
    el.className = "block w-full h-10";
    el.style.borderRadius = "0";
    // Suppress per-clip download prompts:
    //  - `controlsList="nodownload"` hides the native download menu item
    //    AND is the standard signal that well-behaved download managers
    //    (IDM, jDownloader, Video DownloadHelper) check before offering
    //    to download. Remote-playback and playback-rate menu items stay.
    //  - `data-no-idm="1"` is the IDM-specific opt-out marker
    //    (kept for belt-and-braces even though it didn't help on its own).
    el.setAttribute("controlsList", "nodownload");
    el.dataset.noIdm = "1";
    if (opts?.autoplay) el.dataset.autoplay = "1";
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
function useAttachPersistentAudio(containerRef: React.RefObject<HTMLSpanElement>, src: string, autoplay?: boolean): void {
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const el = getOrCreatePersistentAudio(src, { autoplay });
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
  }, [containerRef, src, autoplay]);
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
  src: string;
  caption?: string;
  autoplay?: boolean;
  variant?: CompactAudioVariant;
}

export const CompactAudio = memo(forwardRef<HTMLAudioElement, CompactAudioProps>(
  function CompactAudio({ src, caption, autoplay, variant = "operator" }, ref) {
    bumpRender("CompactAudio");

    const containerRef = useRef<HTMLSpanElement>(null);
    useAttachPersistentAudio(containerRef, src, autoplay);

    // Forwarded refs (used by the autoplay coordinator in InlineWorkspaceMedia)
    // get the cached audio element rather than nothing -- the coordinator can
    // play/pause it like a normal element.
    useEffect(() => {
      const el = audioElementCache.get(src) ?? null;
      if (typeof ref === "function") ref(el);
      else if (ref) (ref as React.MutableRefObject<HTMLAudioElement | null>).current = el;
    }, [ref, src]);

    if (!caption) {
      return <span ref={containerRef} className="not-prose my-1 block min-w-[260px] max-w-[320px] h-10" />;
    }

    return (
      // We use spans (not figure/figcaption) because the assistant's audio
      // markdown can render inside a ReactMarkdown <p>, and <figure>/<div>
      // as a descendant of <p> trips React's validateDOMNesting warning
      // (which can cause hydration mismatches and silent remounts).
      //
      // bg-zinc-100 matches Chrome's native <audio controls> panel colour
      // so the rounded pill doesn't show a silhouette against a different-
      // coloured frame; dark mode mirrors with zinc-800.
      <span className="not-prose my-1 block w-full min-w-[260px] max-w-[320px] overflow-hidden rounded-xl bg-zinc-100 dark:bg-zinc-800" role="group" aria-label="audio with transcript">
        <span ref={containerRef} className="block w-full h-10" />
        <span className={`block px-3 py-2 text-xs italic leading-snug ${CAPTION_VARIANT_CLASS[variant]}`}>
          {caption}
        </span>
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
