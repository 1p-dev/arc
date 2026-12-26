import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Plays a voice's sample, one at a time; pressing the one that plays stops it, and leaving stops it too. A voice has a
 * sample only when its provider gives one (`previewUrl`), so a caller draws no button without it.
 */
export function useVoiceSample() {
  const [playing, setPlaying] = useState<string | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);

  const stop = useCallback(() => {
    audio.current?.pause();
    audio.current = null;
    setPlaying(null);
  }, []);

  const toggle = useCallback(
    (voiceId: string, previewUrl: string) => {
      const same = playing === voiceId;
      stop();
      if (same) return;
      const next = new Audio(previewUrl);
      const done = () => {
        if (audio.current === next) stop();
      };
      next.onended = done;
      next.onerror = done;
      audio.current = next;
      setPlaying(voiceId);
      // A browser that refuses to play leaves the button as it was.
      void Promise.resolve(next.play()).catch(done);
    },
    [playing, stop],
  );

  useEffect(
    () => () => {
      audio.current?.pause();
      audio.current = null;
    },
    [],
  );

  return { playing, toggle, stop };
}
