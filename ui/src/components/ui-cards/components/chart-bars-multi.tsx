/**
 * Multi-series bar charts (`groupedBar` and `stackedBar`, T-1204 / D-1204): plain SVG/HTML views with zero chart
 * library, built strictly on the cards' `--uc-*` and `--uc-series-1..5` tokens.
 *
 * `readChart` in the canon is the single reading shared with channel projection, and `chartValueText` formats values
 * in the reader's locale. Both kinds share a top legend with 10x10 px rounded-square swatches in strict bar/segment
 * order, highlight dimming via `data-dim`, a visually hidden `.uc-sr` summary list, and return `null` when empty.
 *
 * - `groupedBar`: vertical clustered columns over round y-axis gridlines and a crisp zero baseline on wide panes
 *   where every cluster and label fits cleanly; automatically switches to horizontal grouped bar rows on narrow
 *   panes (~360 px), dense sets (e.g. 8x4), or long category labels. Supports negative diverging bars, 1 px zero
 *   hairline stubs, and visible empty slots for `null` gaps.
 * - `stackedBar`: always horizontal 100% proportion bars (`24 px` tall, `2 px` separators) driven by `readChart`'s
 *   largest-remainder 100%-summing shares, with right-aligned category totals when `unit !== "%"`, inline `%` labels
 *   inside segments `>= 36 px` wide, and a quiet `.uc-stack-sub` line beneath the bar for narrower slices.
 */
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { chartValueText, type ChartGroup, type ChartReading } from "../host/canon";
import { weightStyle, type Accessibility } from "./types";

export interface MultiSeriesBarChartProps {
  reading: ChartReading;
  /** Optional explicit width in px; when omitted, measured from the `<figure>` via ResizeObserver (fallback 320). */
  width?: number;
  unit?: string;
  highlight?: string;
  caption?: string;
  accessibility?: Accessibility;
  weight?: number;
}

/** The size the chart's SVG words are drawn at, in px. */
const TYPE = 12;
/** Width used before layout measurement (e.g. layout-free jsdom tests). */
const FALLBACK = 320;
/** Minimum rendered pixel width for an inline `%` label inside a stacked segment. */
const STACK_LABEL_MIN_PX = 36;
/** Separator gap between non-zero stacked segments, in px. */
const STACK_SEG_GAP = 2;

/** Estimated width of a run of text at TYPE px (wide CJK/emoji = 1em, Latin/digits = 0.6em); chooses layout, never cuts. */
function wide(text: string): number {
  let width = 0;
  for (const char of text) width += (char.codePointAt(0) ?? 0) > 0x2e7f ? TYPE : TYPE * 0.6;
  return width;
}

/** A hairline coordinate aligned to the pixel grid. */
const crisp = (v: number): number => Math.round(v) + 0.5;

/** A bar from `base` to `end` along the value axis, spanning `at..at+size` across, rounded at its value tip only. */
function barPath(across: boolean, base: number, end: number, at: number, size: number): string {
  const r = Math.min(3.5, Math.abs(end - base), size / 2);
  const back = end < base ? r : -r;
  const pt = (v: number, c: number): string => (across ? `${v} ${c}` : `${c} ${v}`);
  return `M${pt(base, at)}L${pt(end + back, at)}Q${pt(end, at)} ${pt(end, at + r)}L${pt(end, at + size - r)}Q${pt(end, at + size)} ${pt(end + back, at + size)}L${pt(base, at + size)}Z`;
}

/** Round y-axis ticks covering `lo..hi`, step of 1, 2, 2.5 or 5 times a power of ten. */
function ticks(lo: number, hi: number): number[] {
  const span = hi > lo ? hi - lo : 1;
  const rough = span / 4;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = power * ([1, 2, 2.5, 5].find((m) => m * power >= rough) ?? 10);
  const first = Math.floor(lo / step);
  return Array.from({ length: Math.ceil(hi / step) - first + 1 }, (_, i) => +((first + i) * step).toPrecision(12));
}

/** Format one multi-series category group for `.uc-sr` (language-neutral). */
export function multiBarGroupText(
  group: ChartGroup,
  series: readonly string[],
  kind: "groupedBar" | "stackedBar",
  unit: unknown,
  locale?: string,
): string {
  if (kind === "stackedBar") {
    const shares = group.shares ?? [];
    const parts = series.map((name, i) => `${name} ${shares[i] ?? 0}%`);
    const trimmedUnit = typeof unit === "string" ? unit.trim() : "";
    const totalSuffix = trimmedUnit === "%" ? "" : ` (${chartValueText(group.total, unit, locale)})`;
    return `${group.label}: ${parts.join(", ")}${totalSuffix}`;
  }
  const parts: string[] = [];
  for (let i = 0; i < series.length; i += 1) {
    const v = group.values[i];
    if (typeof v === "number" && Number.isFinite(v)) {
      parts.push(`${series[i]} ${chartValueText(v, unit, locale)}`);
    }
  }
  return `${group.label}: ${parts.join(", ")}`;
}

function resolveMark(reading: ChartReading, groups: readonly ChartGroup[], highlight?: string): number {
  if (reading.mark >= 0 && reading.mark < groups.length) return reading.mark;
  if (typeof highlight === "string" && highlight.trim()) {
    return groups.findIndex((group) => group.label === highlight.trim());
  }
  return -1;
}

function useMeasuredWidth(explicitWidth: number | undefined, active: boolean): [React.RefObject<HTMLElement>, number] {
  const box = useRef<HTMLElement>(null);
  const [measured, setMeasured] = useState(0);
  const hasExplicit = typeof explicitWidth === "number" && Number.isFinite(explicitWidth) && explicitWidth > 0;

  useLayoutEffect(() => {
    if (hasExplicit || !active) return;
    const el = box.current;
    if (!el) return;
    const measure = () => setMeasured(el.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasExplicit, active]);

  return [box, (hasExplicit ? (explicitWidth as number) : measured) || FALLBACK];
}

type GroupedPlot = { layout: "columns" | "rows"; height: number; marks: ReactNode };

function plotGroupedBars(
  groups: readonly ChartGroup[],
  series: readonly string[],
  mark: number,
  w: number,
  unit: string | undefined,
): GroupedPlot {
  const k = series.length;
  const n = groups.length;
  const value = (v: number): string => chartValueText(v, unit);
  const allVals: number[] = [];
  for (const group of groups) {
    for (const v of group.values) {
      if (typeof v === "number" && Number.isFinite(v)) allVals.push(v);
    }
  }
  const minVal = Math.min(0, ...allVals);
  const maxVal = Math.max(0, ...allVals);
  const hasNeg = minVal < 0;
  const grid = ticks(minVal, maxVal > minVal ? maxVal : minVal + 1);
  const bottom = grid[0];
  const top = grid[grid.length - 1];
  const shortUnit = unit && [...unit.trim()].length <= 2 ? unit : undefined;
  const tickTexts = grid.map((t) => chartValueText(t, shortUnit));
  const yAxisLeft = Math.ceil(Math.max(...tickTexts.map(wide), 16) * 1.15 + 10);

  const slot = (w - yAxisLeft) / n;
  const intraGap = k <= 3 ? 4 : 3;
  const interGap = 16;
  const perBar = (slot - interGap - (k - 1) * intraGap) / k;
  const useColumns = w >= 420 && groups.every((group) => wide(group.label) <= slot - 10) && perBar >= 14;
  const dimOf = (gi: number): "" | undefined => (mark >= 0 && gi !== mark ? "" : undefined);

  if (useColumns) {
    const maxBw = k === 2 ? 22 : k === 3 ? 20 : 14;
    const bw = Math.min(maxBw, Math.floor(perBar));
    const clusterW = k * bw + (k - 1) * intraGap;
    const pitchRoom = bw + intraGap - 2;
    const fullTexts = allVals.map((v) => value(v));
    const bareTexts = allVals.map((v) => chartValueText(v, undefined));
    const useFullColLabels = fullTexts.every((t) => wide(t) <= pitchRoom);
    const useBareColLabels = !useFullColLabels && Boolean(shortUnit) && bareTexts.every((t) => wide(t) <= pitchRoom);
    const showColLabels = useFullColLabels || useBareColLabels;
    const colLabelText = (v: number): string => (useFullColLabels ? value(v) : chartValueText(v, undefined));

    const padTop = showColLabels ? 18 : 10;
    const plotH = 152;
    const span = top - bottom || 1;
    const y = (v: number): number => padTop + ((top - v) / span) * plotH;
    const base = y(0);
    const negExtra = hasNeg && showColLabels ? 14 : 0;
    const labelY = padTop + plotH + 18 + negExtra;
    const svgH = labelY + 6;

    return {
      layout: "columns",
      height: svgH,
      marks: (
        <>
          {grid.map((t, ti) => {
            const py = crisp(y(t));
            return (
              <g key={t}>
                <line className={t === 0 ? "uc-chart-base" : "uc-chart-grid"} x1={yAxisLeft} x2={w} y1={py} y2={py} />
                <text className="uc-chart-tick" x={0} y={y(t) + 4}>
                  {tickTexts[ti]}
                </text>
              </g>
            );
          })}
          <g className="uc-chart-grow" data-axis="y" style={{ transformOrigin: `0 ${base}px` }}>
            {groups.map((group, gi) => {
              const cx = yAxisLeft + (gi + 0.5) * slot;
              const x0 = cx - clusterW / 2;
              const dim = dimOf(gi);
              return group.values.map((v, si) => {
                if (v === null) return null;
                const bx = x0 + si * (bw + intraGap);
                const end = v === 0 ? base - 1.5 : y(v);
                return (
                  <path
                    key={`${gi}-${si}`}
                    className="uc-chart-bar"
                    data-series={String(si)}
                    data-dim={dim}
                    data-zero={v === 0 ? "" : undefined}
                    d={barPath(false, base, end, bx, bw)}
                  >
                    <title>{`${group.label} · ${series[si]}: ${value(v)}`}</title>
                  </path>
                );
              });
            })}
          </g>
          {showColLabels ? (
            <g className="uc-chart-late">
              {groups.map((group, gi) => {
                const cx = yAxisLeft + (gi + 0.5) * slot;
                const x0 = cx - clusterW / 2;
                const dim = dimOf(gi);
                return group.values.map((v, si) => {
                  if (v === null) return null;
                  const bx = x0 + si * (bw + intraGap);
                  const by = y(v);
                  const ty = v < 0 ? by + 13 : by - 5;
                  return (
                    <text
                      key={`${gi}-${si}`}
                      className="uc-chart-value"
                      data-dim={dim}
                      x={bx + bw / 2}
                      y={ty}
                      textAnchor="middle"
                    >
                      {colLabelText(v)}
                    </text>
                  );
                });
              })}
            </g>
          ) : null}
          {groups.map((group, gi) => {
            const cx = yAxisLeft + (gi + 0.5) * slot;
            return (
              <text key={gi} className="uc-chart-name" data-dim={dimOf(gi)} x={cx} y={labelY} textAnchor="middle">
                {group.label}
              </text>
            );
          })}
        </>
      ),
    };
  }

  // Narrow pane, dense set, or long labels: horizontal grouped bar rows with zero label collision.
  const barH = 10;
  const barGap = 4;
  const labelH = 18;
  const rowGap = 14;
  const rowH = labelH + k * barH + (k - 1) * barGap + rowGap;
  const svgH = n * rowH - rowGap + 4;

  const posTexts = allVals.filter((v) => v >= 0).map((v) => value(v));
  const negTexts = allVals.filter((v) => v < 0).map((v) => value(v));
  const rightRoom = posTexts.length > 0 ? Math.ceil(Math.max(...posTexts.map(wide)) + 10) : 8;
  const leftRoom = hasNeg ? Math.ceil(Math.max(...negTexts.map(wide)) + 10) : 0;
  const plotLeft = leftRoom;
  const plotRight = Math.max(plotLeft + 40, w - rightRoom);
  const lo = minVal;
  const hi = maxVal > lo ? maxVal : lo + 1;
  const along = (v: number): number => plotLeft + ((v - lo) / (hi - lo)) * (plotRight - plotLeft);
  const base = along(0);

  return {
    layout: "rows",
    height: svgH,
    marks: (
      <>
        {groups.map((group, gi) => {
          if (gi === 0) return null;
          const sepY = crisp(gi * rowH - rowGap / 2);
          return <line key={`sep-${gi}`} className="uc-chart-grid" x1={0} x2={w} y1={sepY} y2={sepY} />;
        })}
        {hasNeg ? <line className="uc-chart-base" x1={crisp(base)} x2={crisp(base)} y1={0} y2={svgH} /> : null}
        <g className="uc-chart-grow" data-axis="x" style={{ transformOrigin: `${base}px 0` }}>
          {groups.map((group, gi) => {
            const y0 = gi * rowH;
            const dim = dimOf(gi);
            return group.values.map((v, si) => {
              if (v === null) return null;
              const by = y0 + labelH + si * (barH + barGap);
              const rawEnd = along(v);
              const end =
                v === 0 ? base + 1.5 : v > 0 ? Math.max(base + 3, rawEnd) : Math.min(base - 3, rawEnd);
              return (
                <path
                  key={`${gi}-${si}`}
                  className="uc-chart-bar"
                  data-series={String(si)}
                  data-dim={dim}
                  data-zero={v === 0 ? "" : undefined}
                  d={barPath(true, base, end, by, barH)}
                >
                  <title>{`${group.label} · ${series[si]}: ${value(v)}`}</title>
                </path>
              );
            });
          })}
        </g>
        <g className="uc-chart-late">
          {groups.map((group, gi) => {
            const y0 = gi * rowH;
            const dim = dimOf(gi);
            return group.values.map((v, si) => {
              if (v === null) return null;
              const by = y0 + labelH + si * (barH + barGap);
              const rawEnd = along(v);
              const below = v < 0;
              const tip =
                v === 0
                  ? base + 7
                  : below
                    ? Math.min(base - 3, rawEnd) - 6
                    : Math.max(base + 3, rawEnd) + 6;
              return (
                <text
                  key={`${gi}-${si}`}
                  className="uc-chart-value"
                  data-dim={dim}
                  x={tip}
                  y={by + 9}
                  textAnchor={below ? "end" : "start"}
                >
                  {value(v)}
                </text>
              );
            });
          })}
        </g>
        {groups.map((group, gi) => (
          <text key={gi} className="uc-chart-name" data-dim={dimOf(gi)} x={0} y={gi * rowH + 12}>
            {group.label}
          </text>
        ))}
      </>
    ),
  };
}

/** Shared legend for multi-series bar charts (10x10 px rounded squares in strict bar/segment order). */
function SeriesLegend({ series }: { series: readonly string[] }) {
  return (
    <p className="uc-chart-legend" data-multi="" aria-hidden="true">
      {series.map((name, i) => (
        <span key={i} data-series={String(i)}>
          {name}
        </span>
      ))}
    </p>
  );
}

/** Grouped bar chart (`kind: "groupedBar"`): desktop vertical clusters auto-switching to narrow horizontal rows. */
export function GroupedBarChart({
  reading,
  width,
  unit,
  highlight,
  caption,
  accessibility,
  weight,
}: MultiSeriesBarChartProps) {
  const groups = reading.groups ?? [];
  const series = reading.series ?? [];
  const drawn = groups.length > 0 && series.length >= 2;
  const [box, w] = useMeasuredWidth(width, drawn);

  if (!drawn) return null;
  const mark = resolveMark(reading, groups, highlight);
  const plot = plotGroupedBars(groups, series, mark, w, unit);
  const text = typeof caption === "string" ? caption.trim() : "";

  return (
    <figure
      ref={box}
      className="uc-chart"
      data-view="Chart"
      data-kind="groupedBar"
      data-layout={plot.layout}
      aria-label={accessibility?.label}
      title={accessibility?.description}
      style={weightStyle(weight)}
    >
      <SeriesLegend series={series} />
      <svg viewBox={`0 0 ${w} ${plot.height}`} width="100%" height={plot.height} aria-hidden="true" focusable="false">
        {plot.marks}
      </svg>
      <ul className="uc-sr">
        {groups.map((group, i) => (
          <li key={i}>{multiBarGroupText(group, series, "groupedBar", unit)}</li>
        ))}
      </ul>
      {text ? <figcaption className="uc-chart-caption">{text}</figcaption> : null}
    </figure>
  );
}

/** 100% stacked proportion bar chart (`kind: "stackedBar"`): always horizontal rows with inline `%` or tiny-slice sub-lines. */
export function StackedBarChart({
  reading,
  width,
  unit,
  highlight,
  caption,
  accessibility,
  weight,
}: MultiSeriesBarChartProps) {
  const groups = reading.groups ?? [];
  const series = reading.series ?? [];
  const drawn = groups.length > 0 && series.length >= 2;
  const [box, w] = useMeasuredWidth(width, drawn);

  if (!drawn) return null;
  const mark = resolveMark(reading, groups, highlight);
  const trimmedUnit = typeof unit === "string" ? unit.trim() : "";
  const showTotal = trimmedUnit !== "%";
  const text = typeof caption === "string" ? caption.trim() : "";

  return (
    <figure
      ref={box}
      className="uc-chart"
      data-view="Chart"
      data-kind="stackedBar"
      data-layout="stacked"
      aria-label={accessibility?.label}
      title={accessibility?.description}
      style={weightStyle(weight)}
    >
      <SeriesLegend series={series} />
      <div className="uc-stack-rows" aria-hidden="true">
        {groups.map((group, gi) => {
          const shares = group.shares ?? [];
          const dim = mark >= 0 && gi !== mark ? "" : undefined;
          const nonZero = shares.filter((pct) => pct > 0).length;
          const availW = Math.max(0, w - Math.max(0, nonZero - 1) * STACK_SEG_GAP);
          const tiny: string[] = [];

          const segments = shares.map((pct, si) => {
            if (pct <= 0) return null;
            const segPx = (pct / 100) * availW;
            const showInside = segPx >= STACK_LABEL_MIN_PX;
            if (!showInside) tiny.push(`${series[si]} ${pct}%`);
            const raw = group.values[si];
            const rawDetail =
              showTotal && typeof raw === "number" && Number.isFinite(raw) ? ` (${chartValueText(raw, unit)})` : "";
            return (
              <div
                key={si}
                className="uc-stack-seg"
                data-series={String(si)}
                style={{ flexGrow: pct, flexShrink: 0, flexBasis: 0 }}
                title={`${series[si]}: ${pct}%${rawDetail}`}
              >
                {showInside ? `${pct}%` : ""}
              </div>
            );
          });

          return (
            <div key={gi} className="uc-stack-row" data-dim={dim}>
              <div className="uc-stack-head">
                <span className="uc-stack-label">{group.label}</span>
                {showTotal ? <span className="uc-stack-total">{chartValueText(group.total, unit)}</span> : null}
              </div>
              <div className="uc-stack-bar">{segments}</div>
              {tiny.length > 0 ? <div className="uc-stack-sub">{tiny.join(" · ")}</div> : null}
            </div>
          );
        })}
      </div>
      <ul className="uc-sr">
        {groups.map((group, i) => (
          <li key={i}>{multiBarGroupText(group, series, "stackedBar", unit)}</li>
        ))}
      </ul>
      {text ? <figcaption className="uc-chart-caption">{text}</figcaption> : null}
    </figure>
  );
}

/** Single dispatcher entry point for `Chart.tsx` (handles both `groupedBar` and `stackedBar`). */
export function MultiSeriesBarChart(props: MultiSeriesBarChartProps) {
  if (props.reading.kind === "stackedBar") return <StackedBarChart {...props} />;
  if (props.reading.kind === "groupedBar") return <GroupedBarChart {...props} />;
  return null;
}

export default MultiSeriesBarChart;
