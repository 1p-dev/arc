import type { SessionRow as SessionRowData } from "@/monitors/hooks";
import { sanitizeAssistantText } from "@/lib/sanitize-text";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

/** Strip bracketed prefixes like `[Mon 2026-02-23 01:39 GMT+1]` from titles. */
export function cleanTitle(raw: string): string {
  return raw.replace(/\[.*?\]\s*/g, "").trim();
}

/** Derive a display title from the session, cleaned of bracket noise.
 *  User-set label takes priority over auto-derived title. */
export function sessionTitle(s: SessionRowData): string {
  const raw = s.label || s.pinLabel || s.derivedTitle || s.displayName || s.key;
  return cleanTitle(raw) || s.key;
}

/** Collapse markdown to a single line for inline rendering. */
function flattenToLine(text: string): string {
  return text
    .replace(/\n+/g, " ")        // newlines to spaces
    .replace(/#{1,6}\s+/g, "")   // strip heading markers
    .replace(/^\s*[-*+]\s+/gm, "") // strip list markers
    .replace(/\s{2,}/g, " ")     // collapse whitespace
    .trim();
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export interface SessionRowProps {
  session: SessionRowData;
  onClick: () => void;
  /** Compact variant (Index recent chats) vs full variant (AgentDetail). */
  compact?: boolean;
}

export function SessionRow({ session: s, onClick, compact }: SessionRowProps) {
  const title = sessionTitle(s);
  const preview = s.lastMessagePreview ? sanitizeAssistantText(s.lastMessagePreview) || undefined : undefined;
  const ageTs = s.lastTextAt ?? s.updatedAt;
  const age = ageTs ? formatAge(Date.now() - ageTs) : "\u2014";

  return (
    <button
      type="button"
      onClick={onClick}
      className={`w-full text-left hover:bg-accent/50 transition-colors ${
        compact ? "px-4 py-2.5" : "px-5 py-3"
      }`}
    >
      {/* Title row */}
      <div className="flex items-baseline gap-2">
        <span className="text-sm text-foreground truncate flex-1">
          {title}
        </span>
        {!compact && s.kind && s.kind !== "direct" && s.kind !== "unknown" && (
          <span className="text-[10px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground shrink-0">
            {s.kind}
          </span>
        )}
      </div>

      {/* Preview + age row */}
      <div className="flex items-baseline gap-2 mt-0.5">
        {preview ? (
          <span className="text-[11px] text-muted-foreground truncate flex-1">{flattenToLine(preview)}</span>
        ) : (
          <span className="flex-1" />
        )}
        <span className="text-[11px] text-muted-foreground/60 tabular-nums shrink-0">{age}</span>
      </div>
    </button>
  );
}
