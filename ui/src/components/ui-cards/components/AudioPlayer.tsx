import { useEffect, useRef, useState } from "react";

import type { ComponentProps } from "./props-b";
import { ChromeIcon } from "./icons";
import { formatClock, isSafeMediaUrl } from "./shared-b";

export type AudioPlayerProps = {
  /** The resolved URL (seam S10). Only `https:` or a same-origin path plays. */
  url: string;
  /** What the clip is, read to screen readers and shown beside the control. */
  description?: string;
};

/**
 * A compact 44 px player: play or pause, a seek slider and the clock. It never
 * autoplays and preloads only metadata. The chat's own CompactAudio lives in
 * `components/chat/`, outside the card chunk's import boundary and tied to the
 * transcript's autoplay cache, so this is its card-sized sibling, not a wrap.
 */
export default function AudioPlayer({ url, description }: ComponentProps<AudioPlayerProps>) {
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const safe = isSafeMediaUrl(url);

  useEffect(() => {
    const el = audio.current;
    if (!el) return;
    const onPlay = () => setPlaying(true);
    const onStop = () => setPlaying(false);
    const onTime = () => setTime(el.currentTime);
    const onMeta = () => setDuration(Number.isFinite(el.duration) ? el.duration : 0);
    el.addEventListener("play", onPlay);
    el.addEventListener("pause", onStop);
    el.addEventListener("ended", onStop);
    el.addEventListener("timeupdate", onTime);
    el.addEventListener("loadedmetadata", onMeta);
    el.addEventListener("durationchange", onMeta);
    return () => {
      el.removeEventListener("play", onPlay);
      el.removeEventListener("pause", onStop);
      el.removeEventListener("ended", onStop);
      el.removeEventListener("timeupdate", onTime);
      el.removeEventListener("loadedmetadata", onMeta);
      el.removeEventListener("durationchange", onMeta);
    };
  }, [url]);

  const subject = description || "audio";
  if (!safe) {
    return (
      <span className="uc-audio-unavailable" role="group" aria-label={`${subject} (unavailable)`}>
        <ChromeIcon name="volume-x" size="sm" />
        Audio unavailable
      </span>
    );
  }

  const toggle = () => {
    const el = audio.current;
    if (!el) return;
    if (!el.paused && !el.ended) el.pause();
    else void el.play().catch(() => setPlaying(false));
  };
  const seek = (value: number) => {
    const el = audio.current;
    if (!el) return;
    try {
      el.currentTime = value;
    } catch {
      /* not seekable yet */
    }
    setTime(value);
  };
  return (
    <div className="uc-audio" role="group" aria-label={subject}>
      <audio ref={audio} src={url} preload="metadata" />
      <button type="button" className="uc-audio-play" aria-label={`${playing ? "Pause" : "Play"} ${subject}`} aria-pressed={playing} onClick={toggle}>
        <ChromeIcon name={playing ? "pause" : "play"} />
      </button>
      {description ? <span className="uc-audio-title">{description}</span> : null}
      <input
        type="range"
        className="uc-audio-seek"
        min={0}
        max={Math.max(duration, 0)}
        step={0.1}
        value={Math.min(time, duration || 0)}
        aria-label={`Seek ${subject}`}
        aria-valuetext={`${formatClock(time)} of ${formatClock(duration)}`}
        onChange={(e) => seek(Number(e.target.value))}
      />
      <span className="uc-audio-time">
        {formatClock(time)} / {formatClock(duration)}
      </span>
    </div>
  );
}
