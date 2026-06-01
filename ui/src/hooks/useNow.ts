import { useEffect, useState } from "react";

/**
 * Returns a `Date` that advances on an interval, so relative-time labels
 * ("3m ago") re-render as wall-clock time passes rather than freezing at the
 * value computed on first render.
 *
 * Use ONE instance high in the tree (see `NowProvider` in the chat thread) and
 * share it via context, rather than one timer per timestamp. The interval is
 * paused while the tab is hidden so a backgrounded chat isn't ticking.
 */
export function useNow(intervalMs = 30_000): Date {
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    let id: ReturnType<typeof setInterval> | null = null;

    const start = () => {
      if (id != null) return;
      setNow(new Date()); // catch up immediately on (re)start
      id = setInterval(() => setNow(new Date()), intervalMs);
    };
    const stop = () => {
      if (id != null) {
        clearInterval(id);
        id = null;
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") start();
      else stop();
    };

    onVisibility(); // start now if visible
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [intervalMs]);

  return now;
}
