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

import { forwardRef } from "react";
import { Quote } from "lucide-react";

const PLAYER_BASE = "block w-full h-10";
const PLAYER_FLAT_STYLE: React.CSSProperties = { borderRadius: 0 };

type CompactAudioVariant = "operator" | "assistant";

const CAPTION_VARIANT_CLASS: Record<CompactAudioVariant, string> = {
  operator: "bg-zinc-900 text-zinc-100 dark:bg-zinc-800",
  assistant: "bg-indigo-900 text-indigo-50 dark:bg-indigo-950",
};

interface CompactAudioProps {
  src: string;
  caption?: string;
  autoplay?: boolean;
  variant?: CompactAudioVariant;
}

export const CompactAudio = forwardRef<HTMLAudioElement, CompactAudioProps>(
  function CompactAudio({ src, caption, autoplay, variant = "operator" }, ref) {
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
      <figure className="not-prose my-1 w-full min-w-[260px] max-w-[320px] overflow-hidden rounded-xl">
        <audio
          ref={ref}
          controls
          preload="metadata"
          src={src}
          data-autoplay={autoplay ? "1" : undefined}
          className={PLAYER_BASE}
          style={PLAYER_FLAT_STYLE}
        />
        <figcaption className={`flex items-start gap-1.5 px-3 py-2 text-xs italic leading-snug ${CAPTION_VARIANT_CLASS[variant]}`}>
          <Quote className="mt-0.5 h-3 w-3 shrink-0 opacity-60" aria-hidden="true" />
          <span>{caption}</span>
        </figcaption>
      </figure>
    );
  },
);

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
