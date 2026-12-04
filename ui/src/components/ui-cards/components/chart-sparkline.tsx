/**
 * Compact inline sparkline module for `Chart` (`kind: "sparkline"`, T-1204 / D-1204).
 *
 * Pure SVG polyline + per-instance soft vertical tint gradient + end dot with surface ring, sized to a fixed 32 px
 * height and `ResizeObserver`-measured width (140 px fallback in layout-free DOM). Draws flat series as a calm
 * horizontal midline (no divide-by-zero), single points as a centred dot, and returns `null` when empty so optional
 * sparkline slots inside repeated `Grid` tiles collapse cleanly.
 *
 * Consumes `ChartReading` from `../host/canon` (`readChart` + `chartValueText`), uses `currentColor` paired with
 * `data-tone` CSS tokens in both light and dark themes, and stays strictly Gate 2 clean (pure JSX SVG).
 */
import { useId, useLayoutEffect, useRef, useState } from "react";
import { chartValueText, type ChartPoint, type ChartReading } from "../host/canon";
import { weightStyle, type Accessibility } from "./types";

export interface SparklineChartProps {
  /** Pre-read sparkline from canon's `readChart`. */
  reading: ChartReading;
  unit?: string;
  caption?: string;
  accessibility?: Accessibility;
  weight?: number;
}

const HEIGHT = 32;
const FALLBACK_WIDTH = 140;
const PAD_X = 3;
const PAD_Y = 4;

const round1 = (value: number): number => Math.round(value * 10) / 10;

function pointSummaryText(point: ChartPoint, unit: string | undefined): string {
  const formatted = chartValueText(point.value, unit);
  return point.label ? `${point.label}: ${formatted}` : formatted;
}

/** Language-neutral screen-reader summary: `<first> → <last>` with `(<low>–<high>)` when extremes sit outside endpoints. */
function sparklineSummary(points: readonly ChartPoint[], unit: string | undefined): string {
  if (points.length === 0) return "";
  if (points.length === 1) return pointSummaryText(points[0], unit);
  const first = points[0];
  const last = points[points.length - 1];
  let lo = first.value;
  let hi = first.value;
  for (const point of points) {
    if (point.value < lo) lo = point.value;
    if (point.value > hi) hi = point.value;
  }
  const trend = `${pointSummaryText(first, unit)} → ${pointSummaryText(last, unit)}`;
  const endLow = Math.min(first.value, last.value);
  const endHigh = Math.max(first.value, last.value);
  if (lo < endLow || hi > endHigh) {
    return `${trend} (${chartValueText(lo, unit)}–${chartValueText(hi, unit)})`;
  }
  return trend;
}

export function SparklineChart({ reading, unit, caption, accessibility, weight }: SparklineChartProps) {
  const box = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(0);
  const gradId = `uc-spark-grad-${useId().replace(/\W/g, "")}`;
  const points = reading.points;
  const drawn = points.length > 0;

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [drawn]);

  if (!drawn) return null;

  const w = width > 0 ? width : FALLBACK_WIDTH;
  const n = points.length;
  let lo = points[0].value;
  let hi = points[0].value;
  for (const point of points) {
    if (point.value < lo) lo = point.value;
    if (point.value > hi) hi = point.value;
  }
  const span = hi - lo;
  const innerW = Math.max(1, w - PAD_X * 2);
  const innerH = HEIGHT - PAD_Y * 2;
  const xAt = (i: number) => (n > 1 ? PAD_X + (i * innerW) / (n - 1) : w / 2);
  const yAt = (v: number) => (span === 0 ? HEIGHT / 2 : PAD_Y + ((hi - v) / span) * innerH);

  const coords = points.map((point, i): [number, number] => [round1(xAt(i)), round1(yAt(point.value))]);
  const last = coords[coords.length - 1];
  const lineD = n > 1 ? coords.map(([px, py], i) => `${i ? "L" : "M"}${px} ${py}`).join("") : "";
  const areaD = n > 1 ? `${lineD}L${last[0]} ${HEIGHT}L${coords[0][0]} ${HEIGHT}Z` : "";

  const tone = reading.tone ?? "brand";
  const summary = sparklineSummary(points, unit);
  const captionText = typeof caption === "string" ? caption.trim() : "";

  return (
    <figure
      ref={box}
      className="uc-sparkline"
      data-view="Chart"
      data-layout="sparkline"
      data-tone={tone}
      aria-label={accessibility?.label}
      title={accessibility?.description}
      style={weightStyle(weight)}
    >
      <svg viewBox={`0 0 ${w} ${HEIGHT}`} width="100%" height={HEIGHT} aria-hidden="true" focusable="false">
        {n > 1 ? (
          <>
            <defs>
              <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="currentColor" stopOpacity={0.2} />
                <stop offset="100%" stopColor="currentColor" stopOpacity={0} />
              </linearGradient>
            </defs>
            <path className="uc-spark-area" d={areaD} fill={`url(#${gradId})`} />
            <path className="uc-spark-line" pathLength={1} d={lineD} />
          </>
        ) : null}
        <circle className="uc-spark-dot" cx={last[0]} cy={last[1]} r={2.75} />
      </svg>
      <span className="uc-sr">{summary}</span>
      {captionText ? <figcaption className="uc-chart-caption">{captionText}</figcaption> : null}
    </figure>
  );
}

export default SparklineChart;
