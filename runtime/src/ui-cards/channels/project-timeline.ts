/**
 * Telegram text projection for `Timeline` components (T-1204 / D-1204, Slice S4).
 *
 * Pure helper calling canon's `readTimeline` directly so channel text and the web view share
 * one coordinate parser. Strictly language-neutral: emits only typographic marks (`│`, `◆`,
 * `·`, `–`, `…`), formatted UTC dates/numbers, and strings from the card's own data.
 */

import {
  readTimeline,
  type TimelineMode,
  type TimelineReading,
  type TimelineRowReading,
} from "../../canon/a2ui-chat-catalogue.mjs";
import { readDataPath } from "../spec-fields.js";
import type { A2UIComponent } from "../types.js";

/** Matches `projection.ts`'s `MAX_LIST_ITEMS` cap for channel output. */
const MAX_LIST_ITEMS = 20;

const CHART_LOCALE = "en-GB";

const FMT_DAY = new Intl.DateTimeFormat(CHART_LOCALE, { day: "numeric", month: "short", timeZone: "UTC" });
const FMT_DAY_YEAR = new Intl.DateTimeFormat(CHART_LOCALE, {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});
const FMT_TIME = new Intl.DateTimeFormat(CHART_LOCALE, {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
  timeZone: "UTC",
});
const FMT_NUM = new Intl.NumberFormat(CHART_LOCALE, { maximumFractionDigits: 2 });

type Scope = Record<string, unknown> | undefined;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function boundPath(value: unknown): string | undefined {
  if (!isPlainObject(value) || typeof value.componentId === "string") {
    return undefined;
  }
  return typeof value.path === "string" ? value.path : undefined;
}

function readBound(path: string, data: Record<string, unknown>, scope: Scope): unknown {
  if (path.startsWith("/")) {
    return readDataPath(data, path);
  }
  return scope ? readDataPath(scope, `/${path}`) : undefined;
}

function resolveValue(value: unknown, data: Record<string, unknown>, scope: Scope): unknown {
  const path = boundPath(value);
  return path === undefined ? value : readBound(path, data, scope);
}

function resolveText(value: unknown, data: Record<string, unknown>, scope: Scope): string | undefined {
  const resolved = resolveValue(value, data, scope);
  if (typeof resolved === "string") {
    return resolved;
  }
  if (typeof resolved === "number" || typeof resolved === "boolean") {
    return String(resolved);
  }
  return undefined;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function spansMultipleYears(min: number, max: number): boolean {
  return new Date(min).getUTCFullYear() !== new Date(max).getUTCFullYear();
}

function sameUtcDay(a: number, b: number): boolean {
  const da = new Date(a);
  const db = new Date(b);
  return (
    da.getUTCFullYear() === db.getUTCFullYear() &&
    da.getUTCMonth() === db.getUTCMonth() &&
    da.getUTCDate() === db.getUTCDate()
  );
}

function formatCoord(
  value: number,
  mode: TimelineMode,
  hasTime: boolean,
  unit: string,
  multiYear: boolean,
): string {
  if (mode === "numeric") {
    const num = FMT_NUM.format(value);
    return unit ? `${unit} ${num}` : num;
  }
  const datePart = multiYear ? FMT_DAY_YEAR.format(value) : FMT_DAY.format(value);
  return hasTime ? `${datePart} ${FMT_TIME.format(value)}` : datePart;
}

function formatRowSpan(row: TimelineRowReading, timeline: TimelineReading, multiYear: boolean): string {
  if (row.milestone) {
    return formatCoord(row.rawStart, timeline.mode, row.hasTime, timeline.unit, multiYear);
  }
  if (timeline.mode === "numeric") {
    const startText = FMT_NUM.format(row.rawStart);
    const endText = FMT_NUM.format(row.rawEnd);
    if (row.rawStart === row.rawEnd) {
      return timeline.unit ? `${timeline.unit} ${startText}` : startText;
    }
    return timeline.unit ? `${timeline.unit} ${startText}–${endText}` : `${startText}–${endText}`;
  }
  if (row.hasTime) {
    if (row.rawStart === row.rawEnd) {
      return formatCoord(row.rawStart, "date", true, "", multiYear);
    }
    if (sameUtcDay(row.rawStart, row.rawEnd)) {
      const day = multiYear ? FMT_DAY_YEAR.format(row.rawStart) : FMT_DAY.format(row.rawStart);
      return `${day} ${FMT_TIME.format(row.rawStart)}–${FMT_TIME.format(row.rawEnd)}`;
    }
    return `${formatCoord(row.rawStart, "date", true, "", multiYear)}–${formatCoord(row.rawEnd, "date", true, "", multiYear)}`;
  }
  if (row.rawStart === row.rawEnd) {
    return formatCoord(row.rawStart, "date", false, "", multiYear);
  }
  const fmt = multiYear ? FMT_DAY_YEAR : FMT_DAY;
  return `${fmt.format(row.rawStart)}–${fmt.format(row.rawEnd)}`;
}

/**
 * Project a `Timeline` component to Telegram-safe Markdown lines.
 * Returns `[]` when the timeline has no valid rows.
 */
export function timelineLines(component: A2UIComponent, data: Record<string, unknown>, scope?: Scope): string[] {
  const timeline = readTimeline({
    rows: resolveValue(component.rows, data, scope),
    milestones: resolveValue(component.milestones, data, scope),
    today: resolveValue(component.today, data, scope),
    todayLabel: resolveText(component.todayLabel, data, scope),
    unit: resolveText(component.unit, data, scope),
  });
  if (timeline.rows.length === 0) {
    return [];
  }

  const multiYear = timeline.mode === "date" && spansMultipleYears(timeline.min, timeline.max);
  const lines: string[] = [];

  if (timeline.today !== null) {
    const todayMultiYear =
      timeline.mode === "date" &&
      (multiYear || new Date(timeline.today).getUTCFullYear() !== new Date(timeline.min).getUTCFullYear());
    const todayText = formatCoord(timeline.today, timeline.mode, timeline.hasTime, timeline.unit, todayMultiYear);
    lines.push(timeline.todayLabel ? `${oneLine(timeline.todayLabel)}: ${todayText}` : `│ ${todayText}`);
  }

  if (timeline.milestones.length > 0) {
    lines.push(
      timeline.milestones
        .map(
          (ms) =>
            `◆ ${oneLine(ms.label)} (${formatCoord(ms.at, timeline.mode, ms.hasTime, timeline.unit, multiYear)})`,
        )
        .join(" · "),
    );
  }

  let lastGroup: string | undefined;
  for (const row of timeline.rows.slice(0, MAX_LIST_ITEMS)) {
    if (row.group && row.group !== lastGroup) {
      if (lines.length > 0) {
        lines.push("");
      }
      lines.push(`**${oneLine(row.group)}**`);
      lastGroup = row.group;
    } else if (!row.group && lastGroup !== undefined) {
      lines.push("");
      lastGroup = undefined;
    }

    const spanText = formatRowSpan(row, timeline, multiYear);
    const label = oneLine(row.label);
    const sublabel = row.sublabel ? oneLine(row.sublabel) : undefined;
    if (row.milestone) {
      lines.push([`◆ **${label}**`, spanText, sublabel].filter(Boolean).join(" · "));
    } else {
      const progressText = row.progress !== undefined ? `${Math.round(row.progress * 100)}%` : undefined;
      lines.push([`**${label}**`, spanText, progressText, sublabel].filter(Boolean).join(" · "));
    }
  }

  if (timeline.rows.length > MAX_LIST_ITEMS) {
    lines.push("…");
  }

  const caption = resolveText(component.caption, data, scope)?.trim();
  if (caption) {
    lines.push(oneLine(caption));
  }

  return lines;
}
