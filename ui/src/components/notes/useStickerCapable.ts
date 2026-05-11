import { useEffect, useState } from "react";

const QUERY = "(min-width: 1024px)";

// Sticker mode is desktop-only -- below `lg` the drawer covers the whole UX
// and floating stickers would be a nuisance, so we hide them entirely.
export function useStickerCapable(): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window !== "undefined" && window.matchMedia(QUERY).matches,
  );
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mql = window.matchMedia(QUERY);
    const handler = (e: MediaQueryListEvent) => setMatches(e.matches);
    mql.addEventListener("change", handler);
    return () => mql.removeEventListener("change", handler);
  }, []);
  return matches;
}
