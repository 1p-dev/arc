/**
 * Pre-compaction triggered pinned directives: reading a session's active
 * `pre-compaction` pins and formatting a compact reminder list (ids + labels/
 * short previews only, never full bodies) for context notices, the
 * pre-compaction warning, and the `oc_subagents compact` confirmation gate.
 */
import { readTriggeredPins, type SessionPin } from "../../sessions/session-pins.js";
import { readPinTargetEntry } from "./pins-store.js";

const TEXT_PREVIEW_MAX_CHARS = 80;
const REMINDER_LIST_MAX_CHARS = 900;

/** Single-line short preview of a text pin, bounded so notices stay small near compaction. */
export function formatPinPreview(value: string, maxChars = TEXT_PREVIEW_MAX_CHARS): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) {
    return collapsed;
  }
  return `${collapsed.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}

/** One bullet line naming a triggered pin without re-sending its body. */
export function formatTriggeredPinLine(pin: SessionPin): string {
  if (pin.kind === "text") {
    return `- ${pin.id}: ${JSON.stringify(formatPinPreview(pin.value))}`;
  }
  return `- ${pin.kind}:${pin.value} (id ${pin.id})`;
}

/**
 * Bullet list of triggered pins, bounded in total length so even 20 triggered
 * pins cannot bloat a near-full context window.
 */
export function formatPreCompactionPinsList(pins: readonly SessionPin[], maxChars = REMINDER_LIST_MAX_CHARS): string {
  const lines: string[] = [];
  let used = 0;
  for (let i = 0; i < pins.length; i += 1) {
    const line = formatTriggeredPinLine(pins[i]);
    const nextUsed = used + (lines.length > 0 ? 1 : 0) + line.length;
    const remaining = pins.length - i;
    if (lines.length > 0 && nextUsed > maxChars) {
      lines.push(`- ...and ${remaining} more (list with pins(action=list))`);
      break;
    }
    lines.push(line);
    used = nextUsed;
  }
  return lines.join("\n");
}

/**
 * Paragraph appended to 80%/90% context notices and the pre-compaction warning
 * when the session has at least one `pre-compaction` pin. Returns undefined
 * when there are none so existing notices stay byte-identical.
 */
export function formatPreCompactionPinsReminder(pins: readonly SessionPin[] | undefined): string | undefined {
  if (!pins || pins.length === 0) {
    return undefined;
  }
  return (
    "Confirm these pinned directives before compaction (already in your pins — review or read them if not in view, and confirm you have followed them):\n" +
    formatPreCompactionPinsList(pins)
  );
}

/** Read the session's current `pre-compaction` pins fresh from the session store. */
export function readPreCompactionPinsForSession(sessionKey: string): SessionPin[] {
  const entry = readPinTargetEntry(sessionKey);
  return readTriggeredPins(entry, "pre-compaction");
}
