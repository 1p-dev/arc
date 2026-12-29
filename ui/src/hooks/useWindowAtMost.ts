import { useEffect, useState } from "react";

/** Whether the window is at most this many pixels wide, followed as it is resized and right from the first render. */
export function useWindowAtMost(px: number): boolean {
  const [within, setWithin] = useState(() => window.innerWidth <= px);
  useEffect(() => {
    const query = window.matchMedia(`(max-width: ${px}px)`);
    const onChange = () => setWithin(window.innerWidth <= px);
    query.addEventListener("change", onChange);
    onChange();
    return () => query.removeEventListener("change", onChange);
  }, [px]);
  return within;
}
