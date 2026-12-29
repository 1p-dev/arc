import type { SessionRow as SessionRowData } from "@/monitors/hooks";
import { timeAgo } from "@/lib/relativeTime";

export const NEW_CHAT_TITLE = "New Chat";

const RAW_AGENT_SESSION_KEY = /^agent:[^:\s]+:.+/;

export function formatAge(ms: number): string {
  return timeAgo(ms);
}

/** Strip bracketed prefixes like `[Mon 2026-02-23 01:39 GMT+1]` or
 *  `[[oc:voice-warmup]]` from titles. `\[+...\]+` consumes double-bracket
 *  markers whole; the leading-`]` strip cleans titles stored back when the
 *  old single-bracket pattern left a stray "] " behind. */
export function cleanTitle(raw: string): string {
  return raw
    .replace(/^\]+\s*/, "")
    .replace(/\[+[^[\]]*\]+\s*/g, "")
    .trim();
}

function usableChatTitle(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const title = cleanTitle(raw);
  if (!title || RAW_AGENT_SESSION_KEY.test(title)) return null;
  return title;
}

/** Resolve the first readable title without exposing an internal session key. */
export function chatTitleOrDefault(
  ...candidates: Array<string | null | undefined>
): string {
  for (const candidate of candidates) {
    const title = usableChatTitle(candidate);
    if (title) return title;
  }
  return NEW_CHAT_TITLE;
}

/** Derive a display title from the session, cleaned of bracket noise.
 *  User-set label takes priority over auto-derived title. Missing or raw
 *  internal titles use the friendly new-chat label. */
export function sessionTitle(s: SessionRowData): string {
  return chatTitleOrDefault(s.label, s.pinLabel, s.derivedTitle, s.displayName);
}
