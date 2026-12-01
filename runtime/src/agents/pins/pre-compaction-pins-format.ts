/**
 * Pure formatting and selection for `pre-compaction` triggered pinned directives.
 *
 * Kept free of store/gateway imports so `compaction-status.ts` and other light
 * runtime leaves can render due pins without pulling the session-store hub into
 * their import graph.
 */
import type { SessionPin } from "../../sessions/session-pins.js";
import { normalizeSystemEntryMeta } from "../../sessions/system-entry.js";
import type { CompactionRequestSource } from "../compaction-status.js";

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

/**
 * Paragraph appended to the completed-compaction status entry when a compaction
 * ran without a pre-compaction reminder turn for active `pre-compaction` pins
 * (an asked-for compaction, a lowered trigger ceiling, or an idle compaction).
 * Returns undefined when none are due so other completed notices stay unchanged.
 */
export function formatPostCompactionDuePinsReminder(pins: readonly SessionPin[] | undefined): string | undefined {
  if (!pins || pins.length === 0) {
    return undefined;
  }
  return (
    "This compaction came without the usual reminder beforehand. These pinned directives were due to be confirmed before it; read them in your pins and run now any check you missed:\n" +
    formatPreCompactionPinsList(pins)
  );
}

function isCompletedCompactionStatusMeta(meta: ReturnType<typeof normalizeSystemEntryMeta>): boolean {
  if (!meta || meta.type !== "compaction" || !meta.data) {
    return false;
  }
  const data = meta.data;
  return (
    data.source === "compaction" &&
    data.event === "status" &&
    data.state === "completed" &&
    typeof data.operationId === "string" &&
    data.operationId.trim().length > 0
  );
}

function readTriggeredPinIds(data: Record<string, unknown> | undefined): string[] {
  const raw = data?.triggeredPins;
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((value): value is string => typeof value === "string" && value.trim().length > 0);
}

/**
 * Decide which active `pre-compaction` pins must be named on the
 * completed-compaction notice.
 *
 * - An operator-requested compaction (`user` — Compact button or `/compact`)
 *   gets no automatic 80%/90%/warning turn ahead of it, so every active
 *   `pre-compaction` pin is named.
 * - An agent-requested compaction (`agent` — `oc_subagents` action `compact`)
 *   has already confirmed its `confirmedPins` at the tool gate, so those are
 *   excluded; any active `pre-compaction` pin not in `confirmedPins` is named,
 *   and if none remain there is no reminder.
 * - An automatic compaction (`auto`: trigger, idle, overflow) names every active
 *   `pre-compaction` pin that did NOT receive an 80%/90% `context-notice` or a
 *   `compaction-warning` followed by an assistant reply in the generation that
 *   just compacted. This catches lowered trigger ceilings, idle compactions,
 *   sudden jumps past the marks, newly added pins, and passive notices written
 *   after the final reply with no turn in between.
 *
 * Must be called with the pre-compaction branch entries (before the new
 * `compaction` entry is appended) so earlier notices in the generation are still
 * visible.
 */
export function selectDuePreCompactionPinsForCompletedNotice(params: {
  pins: readonly SessionPin[];
  requestSource: CompactionRequestSource;
  branchEntries?: readonly unknown[];
  /** Pin ids already confirmed at the `oc_subagents compact` gate for this compaction. */
  confirmedPins?: readonly string[];
}): SessionPin[] {
  if (params.pins.length === 0) {
    return [];
  }
  if (params.requestSource === "user") {
    return [...params.pins];
  }
  if (params.requestSource === "agent") {
    const confirmed = new Set((params.confirmedPins ?? []).map((id) => id.trim()).filter((id) => id.length > 0));
    return params.pins.filter((pin) => !confirmed.has(pin.id));
  }
  const remindedIds = new Set<string>();
  const entries = params.branchEntries ?? [];
  let seenAssistantReplyAfter = false;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index] as { type?: unknown; message?: unknown } | undefined;
    if (!entry || typeof entry !== "object") {
      continue;
    }
    if (entry.type === "compaction") {
      break;
    }
    if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") {
      continue;
    }
    const message = entry.message as { role?: unknown; playerOneSystem?: unknown };
    const meta = normalizeSystemEntryMeta(message.playerOneSystem);
    if (isCompletedCompactionStatusMeta(meta)) {
      break;
    }
    if (message.role === "assistant") {
      seenAssistantReplyAfter = true;
      continue;
    }
    if (!seenAssistantReplyAfter || !meta) {
      continue;
    }
    const isReminderNotice =
      meta.type === "compaction-warning" ||
      (meta.type === "context-notice" && typeof meta.data?.mark === "number" && meta.data.mark >= 80);
    if (!isReminderNotice) {
      continue;
    }
    for (const id of readTriggeredPinIds(meta.data)) {
      remindedIds.add(id);
    }
  }
  return params.pins.filter((pin) => !remindedIds.has(pin.id));
}
