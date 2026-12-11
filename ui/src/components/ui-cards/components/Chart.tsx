/**
 * Chart (DECISIONS 92): a few values to compare at a glance (bars) or a trend over ordered points (a line), drawn as
 * plain SVG with no chart library, in the cards' own colours, type and hairlines: the marks in the brand colour, the
 * words in the muted text colour at 12 px, the values in the text colour, 5% hairlines.
 *
 * The canon's `readChart` is the one reading, shared with the channels, and `chartValueText` writes each value with
 * its unit in the reader's locale. Every point it is given is drawn; the gate holds the cap, nothing cuts here.
 *
 * Bars stand as columns, a value over each and its label under it, when every label and value fits its column's
 * width; otherwise (long labels, a phone) each bar lies along a row under its label, its value at its tip. Bars are at
 * most 24 px thick, rounded at the value's end and square at the baseline, a highlighted bar in the full colour and
 * the others fainter. A line is 2 px with round joins over a few round gridlines, its first one the baseline; the
 * last point and the highlighted one carry a dot and their value. The width is measured (a resize observer), so the
 * words are drawn at their size at any width rather than scaled with the drawing.
 *
 * A line may carry a second series (`compare`, named with the first in `series`; lanes/chart.md, "Second series"):
 * dashed in its own colour, broken where a label has no value of its own, hollow dots where the first has filled ones,
 * so it reads apart from the first without its colour, and a point with no neighbour on either side drawn as its dot;
 * a legend of the two names over the drawing; at a dotted label the higher value is written over its dot and the lower
 * under its own, so the two never meet. Bars draw one series.
 *
 * A line's values keep clear of both lines (live check 2026-10-12, R38): each is tried at its place over or under its
 * dot, then a step further out and to either side, and takes the first place where no segment of either line, no dot
 * and no value already placed meets its words. Each value also has a solid backing: the lines and gridlines are drawn
 * under a mask that cuts a box round its words, so where nothing near its dot is clear a line stops at the box rather
 * than running through the figures, and the box is the colour of whatever the chart sits on, framed or not, in either
 * theme.
 *
 * The drawing is decorative to a screen reader: the values are a visually hidden list (both lines' on each label),
 * then the caption. A chart in a card that arrives after load draws in (motion.css: the bars grow from the baseline,
 * the line along its length and a second one wiped in from the start with it, then the values, under 300 ms); one at
 * rest, and every one under reduced motion, is drawn complete.
 */
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { chartPointText, chartValueText, readChart, type ChartKind, type ChartReading, type Tone } from "../host/canon";
import { MultiSeriesBarChart } from "./chart-bars-multi";
import { SparklineChart } from "./chart-sparkline";
import { weightStyle, type ComponentProps } from "./types";

export interface ChartProps {
  kind: ChartKind;
  /** The points, resolved by the host when bound: `{ label, value }` each (or `{ label, values }` / numbers for multi-series / sparkline). */
  points: unknown;
  /** A line's second series, resolved by the host when bound: `{ label, value }` each, under the labels of points. */
  compare?: unknown;
  /** The series names for the legend (2 for line compare, 2–4 for groupedBar, 2–5 for stackedBar). */
  series?: unknown;
  unit?: string;
  highlight?: string;
  /** Accent tone for `sparkline` charts (defaults to `"brand"`). */
  tone?: Tone;
  caption?: string;
}

/** The size the chart's words are drawn at, in px. */
const TYPE = 12;
/** The width drawn at before the room is known (a test's layout-free DOM). */
const FALLBACK = 320;

/** A run of words' width at TYPE, reckoned (a wide character an em, any other 0.6 of one): it chooses a layout, never cuts. */
function wide(text: string): number {
  let width = 0;
  for (const char of text) width += (char.codePointAt(0) ?? 0) > 0x2e7f ? TYPE : TYPE * 0.6;
  return width;
}

/** A hairline's coordinate, on the pixel grid. */
const crisp = (v: number) => Math.round(v) + 0.5;

type Box = number[];
/**
 * A value's words as a box, `[left, top, right, bottom]`, written at `x` by its anchor with its baseline at `y`: 3 px
 * round them across, 2 over the figures and 3 under a comma's tail, so a line's 2 px kept out of it ends 5 px under the
 * figures.
 */
function wordsBox(text: string, x: number, y: number, anchor: string): Box {
  const w = wide(text);
  const l = anchor === "start" ? x : anchor === "end" ? x - w : x - w / 2;
  return [l - 3, y - 11, l + w + 3, y + 6];
}
/** Whether two boxes overlap. */
const meet = (p: Box, q: Box) => p[0] < q[2] && q[0] < p[2] && p[1] < q[3] && q[1] < p[3];
/** Whether the segment `[x1, y1, x2, y2]` passes through a box (Liang-Barsky). */
function crosses([a, b, c, d]: number[], [l, t, r, u]: Box): boolean {
  let lo = 0;
  let hi = 1;
  for (const [p, q] of [
    [a - c, a - l],
    [c - a, r - a],
    [b - d, b - t],
    [d - b, u - b],
  ]) {
    if (p) {
      if (p < 0) lo = Math.max(lo, q / p);
      else hi = Math.min(hi, q / p);
    } else if (q < 0) return false;
  }
  return lo <= hi;
}

/** A bar from its baseline `base` to `end` along the value axis, across `at` to `at + size`, rounded at its end only. */
function bar(across: boolean, base: number, end: number, at: number, size: number): string {
  const r = Math.min(4, Math.abs(end - base), size / 2);
  const back = end < base ? r : -r;
  const pt = (v: number, c: number) => (across ? `${v} ${c}` : `${c} ${v}`);
  return `M${pt(base, at)}L${pt(end + back, at)}Q${pt(end, at)} ${pt(end, at + r)}L${pt(end, at + size - r)}Q${pt(end, at + size)} ${pt(end + back, at + size)}L${pt(base, at + size)}Z`;
}

/** Round values from `lo` to `hi` for a line's gridlines, a step of 1, 2, 2.5 or 5 times a power of ten: three to six. */
function ticks(lo: number, hi: number): number[] {
  const rough = (hi - lo) / 4;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = power * ([1, 2, 2.5, 5].find((m) => m * power >= rough) ?? 10);
  const first = Math.floor(lo / step);
  return Array.from({ length: Math.ceil(hi / step) - first + 1 }, (_, i) => +((first + i) * step).toPrecision(12));
}

type Plot = { layout: string; height: number; marks: ReactNode };

/**
 * Bars as columns (a value over each, under one below zero, its label under the plot) when every label and value fits
 * its column, else as rows (each bar under its label, its value at its tip, room kept at the end and, below zero, at
 * the start). `along` places a value on the value axis: down from the top for a column, across from the start for a row.
 */
function bars({ points, mark }: ChartReading, w: number, value: (n: number) => string): Plot {
  const texts = points.map((point) => value(point.value));
  const lo = Math.min(0, ...points.map((point) => point.value));
  const hi = Math.max(0, ...points.map((point) => point.value)) || (lo < 0 ? 0 : 1);
  const slot = w / points.length;
  const columns = points.every((point, i) => Math.max(wide(point.label), wide(texts[i])) <= slot - 8);
  const room = Math.max(...texts.map(wide)) + 8;
  const start = lo < 0 ? room : 0;
  const along = (v: number) => (columns ? 18 + ((hi - v) / (hi - lo)) * 150 : start + ((v - lo) / (hi - lo)) * (w - start - room));
  const base = along(0);
  const size = columns ? Math.min(24, slot * 0.6) : 12;
  const under = columns && lo < 0 ? 16 : 0;
  const centre = (i: number) => (i + 0.5) * slot;
  const dim = (i: number) => (mark >= 0 && i !== mark ? "" : undefined);
  return {
    layout: columns ? "columns" : "rows",
    height: columns ? 190 + under : points.length * 44 - 12,
    marks: (
      <>
        <g className="uc-chart-grow" data-axis={columns ? "y" : "x"} style={{ transformOrigin: columns ? `0 ${base}px` : `${base}px 0` }}>
          {points.map((point, i) => (
            <path key={i} className="uc-chart-bar" data-dim={dim(i)} d={bar(!columns, base, along(point.value), columns ? centre(i) - size / 2 : i * 44 + 20, size)} />
          ))}
        </g>
        {columns ? <line className="uc-chart-base" x1={0} x2={w} y1={crisp(base)} y2={crisp(base)} /> : null}
        <g className="uc-chart-late">
          {points.map((point, i) => {
            const below = point.value < 0;
            const tip = along(point.value) + (columns ? (below ? 14 : -6) : below ? -6 : 6);
            return (
              <text key={i} className="uc-chart-value" data-dim={dim(i)} x={columns ? centre(i) : tip} y={columns ? tip : i * 44 + 30} textAnchor={columns ? "middle" : below ? "end" : "start"}>
                {texts[i]}
              </text>
            );
          })}
        </g>
        {points.map((point, i) => (
          <text key={i} className={columns ? undefined : "uc-chart-name"} x={columns ? centre(i) : 0} y={columns ? 184 + under : i * 44 + 12} textAnchor={columns ? "middle" : undefined}>
            {point.label}
          </text>
        ))}
      </>
    ),
  };
}

/**
 * A line over round gridlines from zero, or over the values' own span when they sit well above it; the labels along
 * the bottom every so many so none overlaps, the last always; a dot and its value on the last point and the
 * highlighted one. A second line (`names`) dashed over the same gridlines, through the labels it has a value at, with
 * its own hollow dot and value at the same two, and a hollow dot alone where it has a value with none either side; the
 * labels along the bottom moved down a line so a value written under its dot at the floor stays clear of them. Each
 * value is placed clear of the lines (`place`) and cut out of the drawing under it (the mask `cut`).
 */
function line({ points, mark, names }: ChartReading, w: number, value: (n: number) => string, unit: string | undefined, cut: string): Plot {
  const n = points.length;
  const values = points.flatMap((point) => (point.compare === undefined ? [point.value] : [point.value, point.compare]));
  let lo = Math.min(...values);
  const hi = Math.max(...values);
  if (lo >= 0 && lo <= hi / 2) lo = 0;
  const grid = ticks(lo, hi > lo ? hi : lo + 1);
  const bottom = grid[0];
  const top = grid[grid.length - 1];
  // The gridlines' figures carry a short unit ("£", "%", "kg"); a longer one is the labelled values'. They run from the
  // start, so a figure wider than reckoned ("%" is) never leaves the drawing; the plot starts past the widest, with room.
  const tickTexts = grid.map((t) => chartValueText(t, unit && [...unit.trim()].length <= 2 ? unit : undefined));
  const left = Math.max(...tickTexts.map(wide)) * 1.3 + 8;
  const span = w - left - 6;
  const x = (i: number) => left + (n > 1 ? (i * span) / (n - 1) : span / 2);
  const y = (v: number) => 22 + ((top - v) / (top - bottom)) * 160;
  const first = points.map((point, i) => [x(i), y(point.value)]);
  const second = points.map((point, i) => (point.compare === undefined ? undefined : [x(i), y(point.compare)]));
  const path = first.map(([px, py], i) => `${i ? "L" : "M"}${px} ${py}`).join("");
  // The second line runs on from the label before when that one has a value too, and starts afresh after a gap.
  const dashed = second.map((at, i) => (at ? `${second[i - 1] ? "L" : "M"}${at[0]} ${at[1]}` : "")).join("");
  // What a value keeps clear of: every segment of both lines, every dot, the values placed before it.
  const segments = first.slice(1).flatMap((at, i) => [[...first[i], ...at], ...(second[i] && second[i + 1] ? [[...second[i], ...second[i + 1]]] : [])]);
  const dotted = [...new Set([mark, n - 1])].filter((i) => i >= 0);
  // A point of the second line with no value either side is drawn as its dot (a moveto alone draws nothing).
  const lone = second.flatMap((at, i) => (at && !second[i - 1] && !second[i + 1] && !dotted.includes(i) ? [i] : []));
  const foot = names ? 216 : 200;
  // A dot's 4 px (its edge in the background's colour may go under a value's box): a value at its own place over its
  // dot, 10 px up, meets none of it.
  const taken: Box[] = [...dotted, ...lone].flatMap((i) => [first[i], second[i]]).flatMap((at) => (at ? [[at[0] - 4, at[1] - 4, at[0] + 4, at[1] + 4]] : []));
  // The first point's words run from it and the last's up to it, so neither leaves the drawing; the rest are centred.
  const anchor = (i: number) => (n < 2 ? "middle" : i ? (i === n - 1 ? "end" : "middle") : "start");
  /**
   * A value's place: over its dot (side -1) or under it (1), at its own place or up to three steps of 4 px further out,
   * each step also to either side of the dot where the point is not the first or the last; the first place none of the
   * lines, dots or values placed already meets, inside the drawing and above the labels along the bottom. Where the
   * lines leave no such place near its dot, the nearest place clear of the dots and values, whose box then cuts the
   * lines under it; a value is never moved further from its dot than that to dodge a line.
   */
  const place = (text: string, i: number, [px, py]: number[], sides: number[]) => {
    const anchors = anchor(i) === "middle" && n > 1 ? ["middle", "start", "end"] : [anchor(i)];
    let at = { y: sides[0] < 0 ? py - 10 : py + 20, a: anchors[0] };
    search: for (const steps of [4, 9]) {
      for (let k = 0; k < steps; k += 1) {
        for (const side of sides) {
          for (const a of anchors) {
            const by = side < 0 ? py - 10 - k * 4 : py + 20 + k * 4;
            const b = wordsBox(text, px, by, a);
            if (b[1] >= 0 && b[3] <= foot - 10 && (steps > 4 || !segments.some((segment) => crosses(segment, b))) && !taken.some((other) => meet(other, b))) {
              at = { y: by, a };
              break search;
            }
          }
        }
      }
    }
    const box = wordsBox(text, px, at.y, at.a);
    taken.push(box);
    return { text, x: px, ...at, box };
  };
  // At a dotted label the higher value goes over its dot and the lower under its own; one alone, over first. The last
  // point's are placed first (they have one way to run, up to it; the highlighted one's three), drawn in label order.
  const placed = [...dotted]
    .reverse()
    .map((i) => {
      const other = second[i];
      const under = other !== undefined && other[1] < first[i][1];
      const own = place(value(points[i].value), i, first[i], other ? [under ? 1 : -1] : [-1, 1]);
      return other ? [own, { ...place(value(points[i].compare as number), i, other, [under ? -1 : 1]), compare: true }] : [own];
    })
    .reverse()
    .flat();
  const room = Math.max(...points.map((point) => wide(point.label))) + 12;
  const every = Math.ceil(n / Math.max(1, Math.floor(span / room)));
  const hollow = (at: number[], i: number, alone?: boolean) => <circle key={`c${i}`} className="uc-chart-dot" data-compare="" data-lone={alone ? "" : undefined} cx={at[0]} cy={at[1]} r={4} />;
  return {
    layout: "line",
    height: foot + 6,
    marks: (
      <>
        <mask id={cut}>
          <rect width="100%" height="100%" fill="#fff" />
          {placed.map(({ box }, i) => (
            <rect key={i} x={box[0]} y={box[1]} width={box[2] - box[0]} height={box[3] - box[1]} rx={3} />
          ))}
        </mask>
        <g mask={`url(#${cut})`}>
          {grid.map((t, i) => (
            <g key={t}>
              <line className={i ? "uc-chart-grid" : "uc-chart-base"} x1={left} x2={w} y1={crisp(y(t))} y2={crisp(y(t))} />
              <text className="uc-chart-tick" x={0} y={y(t) + 4}>
                {tickTexts[i]}
              </text>
            </g>
          ))}
          {names ? <path className="uc-chart-line" data-compare="" d={dashed} /> : null}
          <path className="uc-chart-line" pathLength={1} d={path} />
        </g>
        <g className="uc-chart-late">
          {lone.map((i) => hollow(second[i] as number[], i, true))}
          {dotted.map((i) => (
            <g key={i}>
              <circle className="uc-chart-dot" cx={first[i][0]} cy={first[i][1]} r={4} />
              {second[i] ? hollow(second[i], i) : null}
            </g>
          ))}
          {placed.map((v, i) => (
            <text key={i} className="uc-chart-value" data-compare={"compare" in v ? "" : undefined} x={v.x} y={v.y} textAnchor={v.a}>
              {v.text}
            </text>
          ))}
        </g>
        {points.map((point, i) =>
          i === n - 1 || (i % every === 0 && x(n - 1) - x(i) >= room * 1.5) ? (
            <text key={i} x={x(i)} y={foot} textAnchor={anchor(i)}>
              {point.label}
            </text>
          ) : null,
        )}
      </>
    ),
  };
}

export default function Chart({ kind, points, compare, series, unit, highlight, tone, caption, accessibility, weight }: ComponentProps<ChartProps>) {
  const chart = readChart({ kind, points, highlight, compare, series, tone });
  const box = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(0);
  // The mask that cuts a line's values out of the drawing under them, named for this chart alone.
  const cut = `chart-cut-${useId().replace(/\W/g, "")}`;
  const isBarOrLine = chart.kind === "bar" || chart.kind === "line";
  const drawn = isBarOrLine && chart.points.length > 0;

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

  if (chart.kind === "groupedBar" || chart.kind === "stackedBar") {
    return (
      <MultiSeriesBarChart
        reading={chart}
        unit={unit}
        highlight={highlight}
        caption={caption}
        accessibility={accessibility}
        weight={weight}
      />
    );
  }
  if (chart.kind === "sparkline") {
    return <SparklineChart reading={chart} unit={unit} caption={caption} accessibility={accessibility} weight={weight} />;
  }

  if (!drawn) return null;
  const value = (n: number) => chartValueText(n, unit);
  const w = width || FALLBACK;
  const plot = chart.kind === "line" ? line(chart, w, value, unit, cut) : bars(chart, w, value);
  const text = typeof caption === "string" ? caption.trim() : "";

  return (
    <figure ref={box} className="uc-chart" data-view="Chart" data-layout={plot.layout} aria-label={accessibility?.label} title={accessibility?.description} style={weightStyle(weight)}>
      {chart.names ? (
        <p className="uc-chart-legend" aria-hidden="true">
          <span>{chart.names[0]}</span>
          <span data-compare="">{chart.names[1]}</span>
        </p>
      ) : null}
      <svg viewBox={`0 0 ${w} ${plot.height}`} width="100%" height={plot.height} aria-hidden="true" focusable="false">
        {plot.marks}
      </svg>
      <ul className="uc-sr">
        {chart.points.map((point, i) => (
          <li key={i}>{chartPointText(point, chart.names, unit)}</li>
        ))}
      </ul>
      {text ? <figcaption className="uc-chart-caption">{text}</figcaption> : null}
    </figure>
  );
}
