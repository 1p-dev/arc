/**
 * Pure channel-projection helpers for Visual 5 (`Chart` kind="sparkline" and `Meter`, T-1204 / D-1204).
 *
 * Uses the canon readers (`readMeter`, `chartValueText`) directly and emits strictly language-neutral Markdown lines
 * (symbols `→`, `–`, `▰`, `▱`, `·`, formatted figures and units, and card-supplied strings only — zero invented
 * English words). Wired into `channels/projection.ts` in S6.
 */

import { chartValueText, readMeter } from "../../canon/a2ui-chat-catalogue.mjs";
import type { ChartReading } from "../../canon/a2ui-chat-catalogue.mjs";
import { readDataPath } from "../spec-fields.js";
import type { A2UIComponent } from "../types.js";

/** Match `projection.ts`'s fixed channel locale for formatted chart figures. */
const CHART_LOCALE = "en-GB";

/** Ten-cell progress bar width, matching `Stepper`'s `▰`/`▱` bar in `projection.ts`. */
const METER_BAR_CELLS = 10;

type Scope = Record<string, unknown> | undefined;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** A value binding's path (`{ path }`), never a template child (`{ componentId, path }`). */
function boundPath(value: unknown): string | undefined {
  if (!isPlainObject(value) || typeof value.componentId === "string") {
    return undefined;
  }
  return typeof value.path === "string" ? value.path : undefined;
}

function resolveValue(value: unknown, data: Record<string, unknown>, scope: Scope): unknown {
  const path = boundPath(value);
  if (path === undefined) {
    return value;
  }
  if (path.startsWith("/")) {
    return readDataPath(data, path);
  }
  return scope ? readDataPath(scope, `/${path}`) : undefined;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Project a pre-read sparkline `ChartReading` to compact channel lines:
 * - Multi-point: `<first> → <last>` with optional `(<low>–<high>)` when extremes sit outside the endpoints.
 * - Single-point: `<value>` (or `<label>: <value>` when labelled).
 * - Optional `caption` appended as a second line when non-empty.
 * - Empty points: `[]`.
 */
export function sparklineChartLines(reading: ChartReading, unit?: string, caption?: string): string[] {
  const { points } = reading;
  if (points.length === 0) {
    return [];
  }
  const fmt = (value: number) => chartValueText(value, unit, CHART_LOCALE);
  let trend: string;
  if (points.length === 1) {
    const only = points[0];
    trend = only.label ? `${only.label}: ${fmt(only.value)}` : fmt(only.value);
  } else {
    const first = points[0].value;
    const last = points[points.length - 1].value;
    let lo = first;
    let hi = first;
    for (const point of points) {
      if (point.value < lo) {
        lo = point.value;
      }
      if (point.value > hi) {
        hi = point.value;
      }
    }
    const base = `${fmt(first)} → ${fmt(last)}`;
    const endLow = Math.min(first, last);
    const endHigh = Math.max(first, last);
    trend = lo < endLow || hi > endHigh ? `${base} (${fmt(lo)}–${fmt(hi)})` : base;
  }
  const cleanCaption = typeof caption === "string" ? oneLine(caption) : "";
  return cleanCaption ? [trend, cleanCaption] : [trend];
}

/**
 * Project a `Meter` component to one compact channel line:
 * `<10-cell bar> <percent>%` (clamped at 10 filled cells when over 100%), followed by
 * ` · <label>` and ` (<targetLabel>)` when supplied by the card. Returns `[]` when absent or invalid.
 */
export function meterLines(component: A2UIComponent, data: Record<string, unknown>, scope?: Scope): string[] {
  const reading = readMeter({
    value: resolveValue(component.value, data, scope),
    max: resolveValue(component.max, data, scope),
    target: resolveValue(component.target, data, scope),
    tone: resolveValue(component.tone, data, scope),
    label: resolveValue(component.label, data, scope),
    targetLabel: resolveValue(component.targetLabel, data, scope),
  });
  if (!reading) {
    return [];
  }
  const clamped = Math.min(Math.max(reading.value / reading.max, 0), 1);
  const filled = Math.round(clamped * METER_BAR_CELLS);
  const bar = `${"▰".repeat(filled)}${"▱".repeat(METER_BAR_CELLS - filled)} ${reading.percent}%`;
  const parts: string[] = [bar];
  if (reading.label) {
    parts.push(`· ${reading.label}`);
  }
  if (reading.targetLabel) {
    parts.push(`(${reading.targetLabel})`);
  }
  return [parts.join(" ")];
}
