/**
 * Audio playback component for chat message bubbles.
 *
 * Native HTML5 `<audio controls>` -- compact, matches the inline audio bubble
 * the agent gets from `audio_say`. When the gateway transcribes an incoming
 * voice attachment (Groq Whisper), the transcript can be passed as `caption`
 * and renders as a small italic line beneath the player, framing the two as
 * a single voice-note unit.
 */

interface AudioMessagePartProps {
  url: string;
  /** Optional transcript / label rendered beneath the player. */
  caption?: string;
}

export function AudioMessagePart({ url, caption }: AudioMessagePartProps) {
  const player = (
    <audio
      controls
      preload="metadata"
      src={url}
      className="w-full max-w-[320px] h-9"
    />
  );

  if (!caption) {
    return <div className="my-1">{player}</div>;
  }

  return (
    <figure className="my-1 max-w-[320px]">
      {player}
      <figcaption className="mt-1 px-1 text-xs italic text-muted-foreground">
        {caption}
      </figcaption>
    </figure>
  );
}
