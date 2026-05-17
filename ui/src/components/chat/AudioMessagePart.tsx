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

/** Strip Internet Download Manager's `__idm_id__` capture marker from
 *  audio elements as IDM injects it. IDM ignores `controlsList`,
 *  `data-no-idm`, and every other documented attribute; the only
 *  client-side technique with empirical evidence (per IDM forum repros)
 *  is to delete the marker before IDM's panel logic acts on it. This
 *  is cat-and-mouse: IDM has renamed the marker across versions, and
 *  the only fully-reliable suppression is operator-side (add the host
 *  to IDM's File Types -> Sites exclusion list, or uncheck mp3 in File
 *  Types). Installed once at module load. */
const IDM_MARKER_ATTRS = ["__idm_id__", "__idm_frame__"];
let idmStripperInstalled = false;
function installIdmStripper(): void {
  if (idmStripperInstalled) return;
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
  idmStripperInstalled = true;
  const strip = (el: Element): void => {
    for (const a of IDM_MARKER_ATTRS) {
      if (el.hasAttribute(a)) el.removeAttribute(a);
    }
  };
  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.target instanceof Element) strip(m.target);
      for (const n of m.addedNodes) {
        if (n instanceof Element) {
          strip(n);
          for (const attr of IDM_MARKER_ATTRS) {
            n.querySelectorAll?.(`[${attr}]`).forEach(strip);
          }
        }
      }
    }
  });
  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: IDM_MARKER_ATTRS,
  });
  // Strip any markers already in the page
  for (const attr of IDM_MARKER_ATTRS) {
    document.querySelectorAll(`[${attr}]`).forEach(strip);
  }
}

/** Look up (or create) the persistent audio element for this src. */
export function getOrCreatePersistentAudio(src: string, opts?: { autoplay?: boolean }): HTMLAudioElement {
  installIdmStripper();
  let el = audioElementCache.get(src);
  if (!el) {
    el = document.createElement("audio");
    el.controls = true;
    el.preload = "metadata";
    el.src = src;
    el.className = "block w-full h-10";
    el.style.borderRadius = "0";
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
