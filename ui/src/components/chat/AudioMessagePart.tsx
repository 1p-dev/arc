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
 * Layout notes:
 *  - `h-10` matches native audio-control height across Chrome/Safari/Firefox
 *    so the row doesn't reflow when metadata loads.
 *  - `block` kills the inline-block baseline gap that otherwise leaves a
 *    thin seam between the audio and the caption tab.
 *  - `style.borderRadius: 0` flattens the audio element's own rounded ends
 *    so it sits flush against the rounded card frame (rather than showing
 *    a "pill in a box" silhouette).
 *  - `min-w-[260px]` keeps the native controls from getting clipped on
 *    very short captions like "Hello.".
 */

import { forwardRef, memo } from "react";
import { bumpRender } from "@/lib/render-debug";

const PLAYER_BASE = "block w-full h-10";
const PLAYER_FLAT_STYLE: React.CSSProperties = { borderRadius: 0 };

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
    if (!caption) {
      return (
        <audio
          ref={ref}
          controls
          preload="metadata"
          src={src}
          data-autoplay={autoplay ? "1" : undefined}
          className={`${PLAYER_BASE} min-w-[260px] max-w-[320px] not-prose my-1`}
        />
      );
    }
    return (
      // We use spans (not figure/figcaption) because the assistant's audio
      // markdown can render inside a ReactMarkdown <p>, and <figure>/<div>
      // as a descendant of <p> trips React's validateDOMNesting warning
      // (which can cause hydration mismatches and silent remounts -- a
      // likely contributor to earlier flicker). `block` on the wrapping
      // spans gives the same visual layout as figure without the invalid
      // HTML nesting.
      //
      // bg-zinc-100 matches Chrome's native <audio controls> panel colour
      // so the rounded pill doesn't show a silhouette against a different-
      // coloured frame; dark mode mirrors with zinc-800.
      <span className="not-prose my-1 block w-full min-w-[260px] max-w-[320px] overflow-hidden rounded-xl bg-zinc-100 dark:bg-zinc-800" role="group" aria-label="audio with transcript">
        <audio
          ref={ref}
          controls
          preload="metadata"
          src={src}
          data-autoplay={autoplay ? "1" : undefined}
          className={PLAYER_BASE}
          style={PLAYER_FLAT_STYLE}
        />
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
