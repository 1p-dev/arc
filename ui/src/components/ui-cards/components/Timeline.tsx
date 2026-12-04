/**
 * Timeline (T-1204 / D-1204): horizontal duration bars with optional progress fills, row and schedule-wide
 * milestones, and a Today reference line across UTC ISO dates/datetimes or non-negative numeric offsets.
 *
 * Uses the canon's `readTimeline` (shared with Telegram projection) with zero external date/Gantt libraries
 * and pure `--uc-*` tokens. Desktop (>440 px) renders a two-column grid under a shared continuous vertical
 * overlay; narrow panes (<=440 px, `@container uic`) stack each row into label + meta over a full-width
 * track sharing the exact 0%..100% axis. Returns null when there are no valid rows so empty bound sections
 * collapse without a blank box.
 */
import type { CSSProperties } from "react";
import {
  readTimeline,
  type TimelineMilestoneReading,
  type TimelineMode,
  type TimelineReading,
  type TimelineRowReading,
} from "../host/canon";
import { weightStyle, type ComponentProps } from "./types";

export interface TimelineProps {
  /** Schedule bars and row milestones, resolved by the host when bound. */
  rows: unknown;
  /** Schedule-wide vertical milestone gates, resolved by the host when bound. */
  milestones?: unknown;
  /** Vertical reference point: ISO date/datetime or non-negative numeric offset. */
  today?: string | number;
  /** Optional pill label for the Today reference line (falls back to formatted date/offset). */
  todayLabel?: string;
  /** Axis unit for numeric/relative timelines (for example "Week" or "Sprint"). */
  unit?: string;
  /** Quiet note beneath the schedule. */
  caption?: string;
}

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const COMPACT_ROW_THRESHOLD = 12;
const RIGHT_EDGE_FLIP_PCT = 78;
const MIN_TICK_GAP_PCT = 13;

const FMT_DAY = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const FMT_DAY_YEAR = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});
const FMT_MONTH = new Intl.DateTimeFormat("en-GB", { month: "short", timeZone: "UTC" });
const FMT_MONTH_YEAR = new Intl.DateTimeFormat("en-GB", { month: "short", year: "numeric", timeZone: "UTC" });
const FMT_TIME = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
  timeZone: "UTC",
});
const FMT_NUM = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 2 });

type Edge = "start" | "end";

interface AxisTick {
  value: number;
  pct: number;
  label: string;
  edge?: Edge;
}

interface PlacedMilestone {
  ms: TimelineMilestoneReading;
  pct: number;
  edge?: Edge;
  tier: 0 | 1;
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function pctOf(value: number, min: number, span: number): number {
  return clampPct(((value - min) / span) * 100);
}

function edgeFor(pct: number, threshold = 4): Edge | undefined {
  if (pct <= threshold) return "start";
  if (pct >= 100 - threshold) return "end";
  return undefined;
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
    const s = FMT_NUM.format(row.rawStart);
    const e = FMT_NUM.format(row.rawEnd);
    if (row.rawStart === row.rawEnd) return timeline.unit ? `${timeline.unit} ${s}` : s;
    return timeline.unit ? `${timeline.unit} ${s}–${e}` : `${s}–${e}`;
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
  const startDate = new Date(row.rawStart);
  const endDate = new Date(row.rawEnd);
  if (
    startDate.getUTCFullYear() === endDate.getUTCFullYear() &&
    startDate.getUTCMonth() === endDate.getUTCMonth()
  ) {
    const monthYear = multiYear
      ? FMT_MONTH_YEAR.format(row.rawEnd)
      : FMT_MONTH.format(row.rawEnd);
    return `${startDate.getUTCDate()}–${endDate.getUTCDate()} ${monthYear}`;
  }
  const fmt = multiYear ? FMT_DAY_YEAR : FMT_DAY;
  return `${fmt.format(row.rawStart)}–${fmt.format(row.rawEnd)}`;
}

function niceStep(span: number, targetCount: number): number {
  const rough = span / Math.max(1, targetCount);
  const power = 10 ** Math.floor(Math.log10(rough));
  const mult = [1, 2, 2.5, 5].find((candidate) => candidate * power >= rough) ?? 10;
  return power * mult;
}

function finalizeTicks(values: number[], min: number, span: number, labelOf: (value: number) => string): AxisTick[] {
  const unique = [...new Set(values)].filter((v) => v >= min - 1e-6 && v <= min + span + 1e-6).sort((a, b) => a - b);
  const kept: AxisTick[] = [];
  for (const value of unique) {
    const pct = pctOf(value, min, span);
    const prev = kept[kept.length - 1];
    if (prev && pct - prev.pct < MIN_TICK_GAP_PCT) {
      // Keep the rightmost boundary tick over a crowded penultimate tick.
      if (pct >= 99 && kept.length > 1) {
        kept[kept.length - 1] = { value, pct, label: labelOf(value), edge: edgeFor(pct) };
      }
      continue;
    }
    kept.push({ value, pct, label: labelOf(value), edge: edgeFor(pct) });
  }
  return kept;
}

function buildTicks(timeline: TimelineReading, multiYear: boolean): AxisTick[] {
  const { min, max, mode, hasTime, unit } = timeline;
  const span = Math.max(max - min, 1);

  if (mode === "numeric") {
    const step = niceStep(span, 4);
    const first = Math.ceil(min / step) * step;
    const values: number[] = [min];
    for (let v = first; v <= max + step * 1e-6; v += step) {
      values.push(Number(v.toPrecision(12)));
    }
    values.push(max);
    return finalizeTicks(values, min, span, (v) => formatCoord(v, "numeric", false, unit, false));
  }

  // Hourly UTC ticks for short datetime schedules (<= 2 days).
  if (hasTime && span <= 2 * MS_PER_DAY) {
    const stepHours = [1, 2, 3, 4, 6, 8, 12].find((h) => span / (h * MS_PER_HOUR) <= 5.5) ?? 12;
    const stepMs = stepHours * MS_PER_HOUR;
    const first = Math.ceil(min / stepMs) * stepMs;
    const values: number[] = [min];
    for (let v = first; v <= max; v += stepMs) values.push(v);
    values.push(max);
    const singleDay = sameUtcDay(min, max);
    return finalizeTicks(values, min, span, (v) => {
      if (singleDay) return FMT_TIME.format(v);
      const d = new Date(v);
      return d.getUTCHours() === 0 && d.getUTCMinutes() === 0 ? FMT_DAY.format(v) : FMT_TIME.format(v);
    });
  }

  // Daily UTC ticks for schedules up to ~10 weeks.
  if (span <= 70 * MS_PER_DAY) {
    const spanDays = span / MS_PER_DAY;
    const stepDays = [1, 2, 3, 4, 5, 7, 10, 14].find((d) => spanDays / d <= 5.5) ?? 14;
    const stepMs = stepDays * MS_PER_DAY;
    const values: number[] = [];
    for (let v = min; v <= max; v += stepMs) values.push(v);
    if (values[values.length - 1] !== max) values.push(max);
    return finalizeTicks(values, min, span, (v) => (multiYear ? FMT_DAY_YEAR.format(v) : FMT_DAY.format(v)));
  }

  // Monthly UTC ticks for longer roadmaps (> 10 weeks).
  const startDate = new Date(min);
  const endDate = new Date(max);
  const totalMonths =
    (endDate.getUTCFullYear() - startDate.getUTCFullYear()) * 12 +
    (endDate.getUTCMonth() - startDate.getUTCMonth()) +
    1;
  const stepMonths = [1, 2, 3, 6, 12].find((m) => totalMonths / m <= 6) ?? 12;
  const values: number[] = [min];
  let year = startDate.getUTCFullYear();
  let month = startDate.getUTCMonth();
  for (let i = 0; i < 48; i += 1) {
    const ts = Date.UTC(year, month, 1);
    if (ts > max) break;
    if (ts >= min) values.push(ts);
    month += stepMonths;
    year += Math.floor(month / 12);
    month %= 12;
  }
  values.push(max);
  return finalizeTicks(values, min, span, (v) => (multiYear ? FMT_MONTH_YEAR.format(v) : FMT_MONTH.format(v)));
}

function intervalFor(pct: number, widthPct: number, edge: Edge | undefined): [number, number] {
  if (edge === "start") return [pct, pct + widthPct];
  if (edge === "end") return [pct - widthPct, pct];
  return [pct - widthPct / 2, pct + widthPct / 2];
}

function overlaps(a: [number, number], b: [number, number]): boolean {
  return a[0] < b[1] + 1.5 && b[0] < a[1] + 1.5;
}

function placeMilestones(
  milestones: TimelineMilestoneReading[],
  min: number,
  span: number,
  todayBox: [number, number] | null,
): PlacedMilestone[] {
  const ordered = milestones
    .map((ms) => {
      const pct = pctOf(ms.at, min, span);
      const edge = edgeFor(pct, 12);
      const widthPct = Math.min(34, Math.max(10, ms.label.length * 1.4 + 6));
      return { ms, pct, edge, box: intervalFor(pct, widthPct, edge) };
    })
    .sort((a, b) => a.pct - b.pct);

  const tier0: Array<[number, number]> = todayBox ? [todayBox] : [];
  return ordered.map(({ ms, pct, edge, box }) => {
    const collides = tier0.some((existing) => overlaps(existing, box));
    if (!collides) {
      tier0.push(box);
      return { ms, pct, edge, tier: 0 };
    }
    return { ms, pct, edge, tier: 1 };
  });
}

function VerticalLines({
  ticks,
  milestones,
  todayPct,
}: {
  ticks: AxisTick[];
  milestones: PlacedMilestone[];
  todayPct: number | null;
}) {
  return (
    <>
      {ticks.map((tick) => (
        <span key={tick.value} className="uc-timeline-gridline" style={{ left: `${tick.pct}%` }} />
      ))}
      {milestones.map((item, i) => (
        <span
          key={`ms-${i}`}
          className="uc-timeline-gate-line"
          data-tone={item.ms.tone}
          style={{ left: `${item.pct}%` }}
        />
      ))}
      {todayPct !== null ? <span className="uc-timeline-today-line" style={{ left: `${todayPct}%` }} /> : null}
    </>
  );
}

export default function Timeline({
  rows,
  milestones,
  today,
  todayLabel,
  unit,
  caption,
  accessibility,
  weight,
}: ComponentProps<TimelineProps>) {
  const timeline = readTimeline({ rows, milestones, today, todayLabel, unit });
  if (timeline.rows.length === 0) return null;

  const span = Math.max(timeline.max - timeline.min, 1);
  const multiYear = timeline.mode === "date" && spansMultipleYears(timeline.min, timeline.max);
  const ticks = buildTicks(timeline, multiYear);

  const todayMultiYear =
    timeline.mode === "date" &&
    timeline.today !== null &&
    (multiYear || new Date(timeline.today).getUTCFullYear() !== new Date(timeline.min).getUTCFullYear());
  const todayFormatted =
    timeline.today !== null
      ? formatCoord(timeline.today, timeline.mode, timeline.hasTime, timeline.unit, todayMultiYear)
      : "";
  const todayBaseText =
    timeline.today !== null
      ? timeline.todayLabel
        ? `${timeline.todayLabel} · ${todayFormatted}`
        : todayFormatted
      : "";
  const todayPct = timeline.today !== null && timeline.todayPosition === "in" ? pctOf(timeline.today, timeline.min, span) : null;
  const todayEdge: Edge | undefined =
    timeline.todayPosition === "before"
      ? "start"
      : timeline.todayPosition === "after"
        ? "end"
        : todayPct !== null
          ? edgeFor(todayPct, 12)
          : undefined;
  const todayPillLeft =
    timeline.todayPosition === "before" ? 0 : timeline.todayPosition === "after" ? 100 : todayPct;
  const todayPillText =
    timeline.todayPosition === "before"
      ? `← ${todayBaseText}`
      : timeline.todayPosition === "after"
        ? `${todayBaseText} →`
        : todayBaseText;
  const todayBox =
    todayPillLeft !== null
      ? intervalFor(todayPillLeft, Math.min(34, Math.max(12, todayPillText.length * 1.45 + 6)), todayEdge)
      : null;

  const placedMilestones = placeMilestones(timeline.milestones, timeline.min, span, todayBox);
  const hasTwoTiers = placedMilestones.some((item) => item.tier === 1);
  const hasHeaderMarkers = todayPillLeft !== null || placedMilestones.length > 0;
  const compact = timeline.rows.length > COMPACT_ROW_THRESHOLD;
  const captionText = typeof caption === "string" ? caption.trim() : "";

  let lastGroup: string | undefined;
  const entries: Array<{ kind: "group"; group: string } | { kind: "row"; row: TimelineRowReading; first: boolean }> =
    [];
  timeline.rows.forEach((row, index) => {
    let first = index === 0;
    if (row.group && row.group !== lastGroup) {
      entries.push({ kind: "group", group: row.group });
      lastGroup = row.group;
      first = true;
    } else if (!row.group) {
      lastGroup = undefined;
    }
    entries.push({ kind: "row", row, first });
  });

  return (
    <figure
      className="uc-timeline"
      data-view="Timeline"
      data-compact={compact ? "" : undefined}
      aria-label={accessibility?.label}
      title={accessibility?.description}
      style={weightStyle(weight)}
    >
      <div className="uc-timeline-axis-row" aria-hidden="true">
        <div className="uc-timeline-axis-spacer" />
        <div
          className="uc-timeline-axis"
          data-markers={hasHeaderMarkers ? "" : undefined}
          data-tiers={hasTwoTiers ? "2" : undefined}
        >
          {todayPillLeft !== null ? (
            <span
              className="uc-timeline-today-pill"
              data-edge={todayEdge}
              data-outside={timeline.todayPosition !== "in" ? timeline.todayPosition : undefined}
              style={{ left: `${todayPillLeft}%` }}
            >
              {todayPillText}
            </span>
          ) : null}
          {placedMilestones.map((item, i) => (
            <span
              key={i}
              className="uc-timeline-gate-tag"
              data-tone={item.ms.tone}
              data-edge={item.edge}
              data-tier={item.tier === 1 ? "1" : undefined}
              style={{ left: `${item.pct}%` }}
            >
              <span className="uc-timeline-gate-diamond" />
              {item.ms.label}
            </span>
          ))}
          {ticks.map((tick) => (
            <span
              key={tick.value}
              className="uc-timeline-tick"
              data-edge={tick.edge}
              style={{ left: `${tick.pct}%` }}
            >
              {tick.label}
            </span>
          ))}
        </div>
      </div>

      <div className="uc-timeline-body">
        <div className="uc-timeline-overlay" aria-hidden="true">
          <VerticalLines ticks={ticks} milestones={placedMilestones} todayPct={todayPct} />
        </div>

        {entries.map((entry, idx) => {
          if (entry.kind === "group") {
            return (
              <div key={`g-${idx}`} className="uc-timeline-group">
                <div className="uc-timeline-group-label">{entry.group}</div>
                <div className="uc-timeline-group-track" aria-hidden="true" />
              </div>
            );
          }

          const { row, first } = entry;
          const spanText = formatRowSpan(row, timeline, multiYear);
          const progressPct = row.progress !== undefined ? Math.round(row.progress * 100) : null;
          const narrowMeta = row.milestone
            ? `◆ ${spanText}`
            : progressPct !== null
              ? `${spanText} · ${progressPct}%`
              : spanText;
          const desktopTag = progressPct !== null ? `${progressPct}%` : spanText;

          const leftPct = pctOf(row.start, timeline.min, span);
          const rightPct = pctOf(row.end, timeline.min, span);
          const widthPct = Math.max(0, rightPct - leftPct);

          let tagSide: "right" | "left" | "inside" = "right";
          let tagLeftPct = rightPct;
          if (row.milestone) {
            tagSide = leftPct > RIGHT_EDGE_FLIP_PCT ? "left" : "right";
            tagLeftPct = leftPct;
          } else if (rightPct > RIGHT_EDGE_FLIP_PCT) {
            if (leftPct < 20) {
              tagSide = "inside";
            } else {
              tagSide = "left";
              tagLeftPct = leftPct;
            }
          }

          const clampEnd = rightPct >= 99 && widthPct < 4;
          const barStyle: CSSProperties = clampEnd
            ? { right: 0, width: `${widthPct}%` }
            : { left: `${leftPct}%`, width: `${widthPct}%` };

          return (
            <div key={`r-${idx}`} className="uc-timeline-row" data-first={first ? "" : undefined}>
              <div className="uc-timeline-row-head">
                <div className="uc-timeline-row-main">
                  <span className="uc-timeline-row-label">{row.label}</span>
                  <span className="uc-timeline-row-meta" aria-hidden="true">
                    {narrowMeta}
                  </span>
                </div>
                {row.sublabel ? <span className="uc-timeline-row-sub">{row.sublabel}</span> : null}
              </div>

              <div className="uc-timeline-track" aria-hidden="true">
                <span className="uc-timeline-track-lines">
                  <VerticalLines ticks={ticks} milestones={placedMilestones} todayPct={todayPct} />
                </span>

                {row.milestone ? (
                  <>
                    <span
                      className="uc-timeline-diamond"
                      data-tone={row.tone}
                      data-edge={edgeFor(leftPct, 3)}
                      style={{ left: `${leftPct}%` }}
                    />
                    <span
                      className="uc-timeline-bar-tag"
                      data-side={tagSide}
                      data-milestone=""
                      style={{ left: `${tagLeftPct}%` }}
                    >
                      {desktopTag}
                    </span>
                  </>
                ) : (
                  <>
                    <div className="uc-timeline-bar" data-tone={row.tone} style={barStyle}>
                      {progressPct !== null ? (
                        <div className="uc-timeline-bar-fill" style={{ width: `${progressPct}%` }} />
                      ) : null}
                      {tagSide === "inside" ? (
                        <span className="uc-timeline-bar-inner" data-tone={row.tone}>
                          {desktopTag}
                        </span>
                      ) : null}
                    </div>
                    {tagSide !== "inside" ? (
                      <span
                        className="uc-timeline-bar-tag"
                        data-side={tagSide}
                        style={{ left: `${tagLeftPct}%` }}
                      >
                        {desktopTag}
                      </span>
                    ) : null}
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <ul className="uc-sr">
        {timeline.today !== null ? (
          <li>{timeline.todayLabel ? `${timeline.todayLabel}: ${todayFormatted}` : todayFormatted}</li>
        ) : null}
        {timeline.milestones.map((ms, i) => (
          <li key={`ms-sr-${i}`}>
            {`◆ ${ms.label}: ${formatCoord(ms.at, timeline.mode, ms.hasTime, timeline.unit, multiYear)}`}
          </li>
        ))}
        {timeline.rows.map((row, i) => {
          const spanText = formatRowSpan(row, timeline, multiYear);
          const pct = row.progress !== undefined ? `, ${Math.round(row.progress * 100)}%` : "";
          const prefix = row.group ? `${row.group} — ` : "";
          const sub = row.sublabel ? ` (${row.sublabel})` : "";
          const mark = row.milestone ? "◆ " : "";
          return <li key={`row-sr-${i}`}>{`${mark}${prefix}${row.label}${sub}: ${spanText}${pct}`}</li>;
        })}
      </ul>

      {captionText ? <figcaption className="uc-timeline-caption">{captionText}</figcaption> : null}
    </figure>
  );
}
