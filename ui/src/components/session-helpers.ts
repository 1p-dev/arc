import type { SessionRow as SessionRowData } from "@/monitors/hooks";

export function formatAge(ms: number): string {
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const days = Math.floor(hr / 24);
  return `${days}d ago`;
}

/** Strip bracketed prefixes like `[Mon 2026-02-23 01:39 GMT+1]` or
 *  `[[oc:voice-warmup]]` from titles. `\[+...\]+` consumes double-bracket
 *  markers whole; the leading-`]` strip cleans titles stored back when the
 *  old single-bracket pattern left a stray "] " behind. */
export function cleanTitle(raw: string): string {
  return raw
    .replace(/^\]+\s*/, "")
    .replace(/\[+[^\[\]]*\]+\s*/g, "")
    .trim();
}

/** Derive a display title from the session, cleaned of bracket noise.
 *  User-set label takes priority over auto-derived title. */
export function sessionTitle(s: SessionRowData): string {
  const raw = s.label || s.pinLabel || s.derivedTitle || s.displayName || s.key;
  return cleanTitle(raw) || s.key;
}
