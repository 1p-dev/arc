import { chartValueText, type ChartReading } from "../../canon/a2ui-chat-catalogue.mjs";

/** Channel projection has no reader locale; format figures with en-GB matching projection.ts. */
const CHART_LOCALE = "en-GB";

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Project a multi-series bar `Chart` (`groupedBar` or `stackedBar`, T-1204 / D-1204) to
 * language-neutral channel lines (Telegram-safe Markdown, zero invented English words).
 *
 * - `groupedBar`: `Label: SeriesA val, SeriesB val` (omitting `null` gaps).
 * - `stackedBar`: `Label: SeriesA 44%, SeriesB 28%, ... (total)` (omitting `(total)` when `unit === "%"`).
 * - Bolds the highlighted category when present, else the category with the highest total (first of a tie).
 * - Appends the cleaned single-line caption when supplied.
 */
export function multiBarChartLines(
  reading: ChartReading,
  unit?: string,
  highlight?: string,
  caption?: string,
): string[] {
  if (reading.kind !== "groupedBar" && reading.kind !== "stackedBar") {
    return [];
  }
  const groups = reading.groups ?? [];
  const series = reading.series ?? [];
  if (groups.length === 0 || series.length < 2) {
    return [];
  }

  const trimmedHighlight = typeof highlight === "string" ? oneLine(highlight) : "";
  const explicit =
    reading.mark >= 0 && reading.mark < groups.length
      ? reading.mark
      : trimmedHighlight
        ? groups.findIndex((group) => group.label === trimmedHighlight)
        : -1;
  const focus =
    explicit >= 0
      ? explicit
      : groups.reduce((best, group, index) => (group.total > groups[best].total ? index : best), 0);

  const trimmedUnit = typeof unit === "string" ? unit.trim() : "";

  const lines = groups.map((group, index) => {
    let body: string;
    if (reading.kind === "stackedBar") {
      const shares = group.shares ?? [];
      const parts = series.map((name, i) => `${name} ${shares[i] ?? 0}%`);
      const totalSuffix = trimmedUnit === "%" ? "" : ` (${chartValueText(group.total, unit, CHART_LOCALE)})`;
      body = `${group.label}: ${parts.join(", ")}${totalSuffix}`;
    } else {
      const parts: string[] = [];
      for (let i = 0; i < series.length; i += 1) {
        const value = group.values[i];
        if (typeof value === "number" && Number.isFinite(value)) {
          parts.push(`${series[i]} ${chartValueText(value, unit, CHART_LOCALE)}`);
        }
      }
      body = `${group.label}: ${parts.join(", ")}`;
    }
    return index === focus ? `**${body}**` : body;
  });

  const cleanCaption = typeof caption === "string" ? oneLine(caption) : "";
  return cleanCaption ? [...lines, cleanCaption] : lines;
}
