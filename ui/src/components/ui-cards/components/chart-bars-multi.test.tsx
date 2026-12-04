/**
 * Multi-series bar charts (`groupedBar` and `stackedBar`, T-1204 / D-1204):
 * responsive column/row switch, negative diverging bars, `null` gaps, 0-value stubs,
 * 100% stacked inline vs tiny-slice sub-lines, highlight dimming, dense caps (8x4 & 12x5),
 * `.uc-sr` accessible summary, empty/null render, and CSS partial hygiene for S6.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, render, screen, within } from "@testing-library/react";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readChart } from "../host/canon";
import MultiSeriesBarChart, {
  GroupedBarChart,
  StackedBarChart,
  type MultiSeriesBarChartProps,
} from "./chart-bars-multi";

type Observed = { callback: ResizeObserverCallback; targets: Set<Element>; observer: ResizeObserver };
const observers = new Set<Observed>();

class ResizeObserverFake {
  private readonly entry: Observed;
  constructor(callback: ResizeObserverCallback) {
    this.entry = { callback, targets: new Set(), observer: this as unknown as ResizeObserver };
    observers.add(this.entry);
  }
  observe(target: Element) {
    this.entry.targets.add(target);
  }
  unobserve(target: Element) {
    this.entry.targets.delete(target);
  }
  disconnect() {
    this.entry.targets.clear();
    observers.delete(this.entry);
  }
}

function reportResize() {
  act(() => {
    for (const { callback, targets, observer } of [...observers]) {
      if (targets.size) callback([...targets].map((target) => ({ target }) as ResizeObserverEntry), observer);
    }
  });
}

let room = 680;
const original = {
  observer: globalThis.ResizeObserver,
  clientWidth: Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth"),
};

beforeAll(() => {
  globalThis.ResizeObserver = ResizeObserverFake as unknown as typeof ResizeObserver;
  Object.defineProperty(Element.prototype, "clientWidth", {
    configurable: true,
    get(this: Element) {
      return this.classList.contains("uc-chart") ? room : 0;
    },
  });
});

afterAll(() => {
  globalThis.ResizeObserver = original.observer;
  if (original.clientWidth) Object.defineProperty(Element.prototype, "clientWidth", original.clientWidth);
});

beforeEach(() => {
  room = 680;
});

const REVENUE_SERIES = ["Direct", "Partner", "Self-serve"];
const REVENUE_POINTS = [
  { label: "Q1", values: [42, 28, 19] },
  { label: "Q2", values: [48, 31, 24] },
  { label: "Q3", values: [61, 36, 33] },
  { label: "Q4", values: [54, 39, 29] },
];

const TICKET_SERIES = ["Web", "Telegram", "Email", "Voice"];
const TICKET_POINTS = [
  { label: "Q1", values: [317, 202, 137, 64] },
  { label: "Q2", values: [332, 267, 138, 73] },
  { label: "Q3", values: [329, 347, 134, 80] },
  { label: "Q4", values: [287, 344, 115, 74] },
];

function drawMulti(props: MultiSeriesBarChartProps) {
  const out = render(<MultiSeriesBarChart {...props} />);
  const figure = out.container.querySelector("figure.uc-chart") as HTMLElement | null;
  const texts = (selector: string) => (figure ? [...figure.querySelectorAll(selector)].map((n) => n.textContent) : []);
  return { ...out, figure, texts };
}

describe("MultiSeriesBarChart: groupedBar", () => {
  it("renders vertical clustered columns on desktop width with y-axis gridlines, zero baseline, legend swatches, and .uc-sr", () => {
    const reading = readChart({
      kind: "groupedBar",
      series: REVENUE_SERIES,
      points: REVENUE_POINTS,
      highlight: "Q3",
    });
    const { figure, texts } = drawMulti({
      reading,
      unit: "£",
      caption: "Finance close, FY2026",
    });
    expect(figure).not.toBeNull();
    expect(figure?.getAttribute("data-kind")).toBe("groupedBar");
    expect(figure?.getAttribute("data-layout")).toBe("columns");

    // Shared legend in strict series order with data-series="0..2"
    const legendSpans = [...(figure?.querySelectorAll(".uc-chart-legend[data-multi] span") ?? [])];
    expect(legendSpans.map((el) => [el.getAttribute("data-series"), el.textContent])).toEqual([
      ["0", "Direct"],
      ["1", "Partner"],
      ["2", "Self-serve"],
    ]);
    expect(figure?.querySelector(".uc-chart-legend")?.getAttribute("aria-hidden")).toBe("true");

    // 4 categories x 3 series = 12 bars, y-axis ticks and baseline present
    expect(figure?.querySelectorAll("path.uc-chart-bar")).toHaveLength(12);
    expect(figure?.querySelectorAll("line.uc-chart-base")).toHaveLength(1);
    expect(figure?.querySelectorAll("line.uc-chart-grid").length).toBeGreaterThanOrEqual(3);
    expect(texts("text.uc-chart-tick")[0]).toBe("£0");
    expect(texts("text.uc-chart-name")).toEqual(["Q1", "Q2", "Q3", "Q4"]);

    // Highlight dimming: only Q3 (indices 6, 7, 8) is undimmed
    const barDims = [...(figure?.querySelectorAll("path.uc-chart-bar") ?? [])].map((bar) => bar.hasAttribute("data-dim"));
    expect(barDims).toEqual([true, true, true, true, true, true, false, false, false, true, true, true]);
    const nameDims = [...(figure?.querySelectorAll("text.uc-chart-name") ?? [])].map((n) => n.hasAttribute("data-dim"));
    expect(nameDims).toEqual([true, true, false, true]);

    // Screen reader list + caption
    const list = within(screen.getByRole("figure")).getByRole("list");
    expect(list.className).toBe("uc-sr");
    expect(within(list).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "Q1: Direct £42, Partner £28, Self-serve £19",
      "Q2: Direct £48, Partner £31, Self-serve £24",
      "Q3: Direct £61, Partner £36, Self-serve £33",
      "Q4: Direct £54, Partner £39, Self-serve £29",
    ]);
    expect(figure?.lastElementChild?.tagName).toBe("FIGCAPTION");
    expect(figure?.querySelector("figcaption.uc-chart-caption")?.textContent).toBe("Finance close, FY2026");
  });

  it("auto-switches from vertical columns to horizontal grouped rows on narrow panes (~360px), long labels, and ResizeObserver changes", () => {
    const reading = readChart({ kind: "groupedBar", series: REVENUE_SERIES, points: REVENUE_POINTS });
    room = 360;
    const { figure, texts } = drawMulti({ reading, unit: "£" });
    expect(figure?.getAttribute("data-layout")).toBe("rows");
    expect(texts("text.uc-chart-name")).toEqual(["Q1", "Q2", "Q3", "Q4"]);
    expect(texts("text.uc-chart-value")).toEqual([
      "£42",
      "£28",
      "£19",
      "£48",
      "£31",
      "£24",
      "£61",
      "£36",
      "£33",
      "£54",
      "£39",
      "£29",
    ]);

    // Resizing wider returns to columns
    room = 680;
    reportResize();
    expect(figure?.getAttribute("data-layout")).toBe("columns");

    // Long category labels force horizontal rows even on desktop 680px
    const longLabels = readChart({
      kind: "groupedBar",
      series: ["Plan A", "Plan B"],
      points: [
        { label: "North America Enterprise Division", values: [120, 95] },
        { label: "Europe Middle East and Africa Region", values: [110, 88] },
        { label: "Asia Pacific Growth Markets", values: [90, 102] },
      ],
    });
    const wide = drawMulti({ reading: longLabels, width: 680 });
    expect(wide.figure?.getAttribute("data-layout")).toBe("rows");
  });

  it("supports negative diverging grouped bars in both columns and rows layouts", () => {
    const reading = readChart({
      kind: "groupedBar",
      series: ["Actual", "Variance"],
      points: [
        { label: "Q1", values: [40, -12] },
        { label: "Q2", values: [25, 8] },
      ],
    });

    // Columns: negative bar tip lies below zero baseline (greater SVG y)
    const desktop = drawMulti({ reading, width: 680, unit: "£" });
    expect(desktop.figure?.getAttribute("data-layout")).toBe("columns");
    const baseY = Number(desktop.figure?.querySelector("line.uc-chart-base")?.getAttribute("y1"));
    const colBars = [...(desktop.figure?.querySelectorAll("path.uc-chart-bar") ?? [])];
    expect(colBars).toHaveLength(4);
    const colTip = (el: Element) => Number(/L\S+ (-?[\d.]+)Q/.exec(el.getAttribute("d") ?? "")?.[1]);
    expect(colTip(colBars[0])).toBeLessThan(baseY); // +40 goes up
    expect(colTip(colBars[1])).toBeGreaterThan(baseY); // -12 goes down

    // Rows: vertical zero baseline drawn, negative bar extends left of baseline (smaller SVG x)
    const narrow = drawMulti({ reading, width: 360, unit: "£" });
    expect(narrow.figure?.getAttribute("data-layout")).toBe("rows");
    const baseLine = narrow.figure?.querySelector("line.uc-chart-base");
    expect(baseLine).not.toBeNull();
    const baseX = Number(baseLine?.getAttribute("x1"));
    const rowBars = [...(narrow.figure?.querySelectorAll("path.uc-chart-bar") ?? [])];
    const rowTip = (el: Element) => Number(/L(-?[\d.]+) \S+Q/.exec(el.getAttribute("d") ?? "")?.[1]);
    expect(rowTip(rowBars[0])).toBeGreaterThan(baseX);
    expect(rowTip(rowBars[1])).toBeLessThan(baseX);
    expect(narrow.texts("text.uc-chart-value")).toEqual(["£40", "-£12", "£25", "£8"]);
  });

  it("leaves null gaps visibly empty without bogus zero bars and draws 1 px hairline stubs for 0 values", () => {
    const reading = readChart({
      kind: "groupedBar",
      series: ["A", "B", "C"],
      points: [
        { label: "P1", values: [30, null, 0] },
        { label: "P2", values: [0, 20, null] },
      ],
    });

    for (const width of [680, 360]) {
      const { figure, unmount } = drawMulti({ reading, width });
      // 6 slots minus 2 nulls = 4 bars drawn
      const bars = [...(figure?.querySelectorAll("path.uc-chart-bar") ?? [])];
      expect(bars, `width=${width}`).toHaveLength(4);
      // Series indices preserve exact alignment (0, 2 on P1; 0, 1 on P2)
      expect(bars.map((b) => b.getAttribute("data-series"))).toEqual(["0", "2", "0", "1"]);
      // Zero values carry data-zero hairline stub marker
      const zeroStubs = figure?.querySelectorAll("path.uc-chart-bar[data-zero]") ?? [];
      expect(zeroStubs).toHaveLength(2);
      // SR list omits null series cleanly while retaining 0 values
      const items = [...(figure?.querySelectorAll("ul.uc-sr li") ?? [])].map((li) => li.textContent);
      expect(items).toEqual(["P1: A 30, C 0", "P2: A 0, B 20"]);
      unmount();
    }
  });

  it("handles the dense 8x4 groupedBar cap cleanly by switching to horizontal rows with zero clipping", () => {
    const dense = readChart({
      kind: "groupedBar",
      series: ["North", "South", "East", "West"],
      points: Array.from({ length: 8 }, (_, i) => ({
        label: `M${i + 1}`,
        values: [10 + i * 3, 14 + i * 2, 8 + i * 4, 12 + i],
      })),
    });
    const { figure } = drawMulti({ reading: dense, width: 648 });
    expect(figure?.getAttribute("data-layout")).toBe("rows");
    expect(figure?.querySelectorAll("path.uc-chart-bar")).toHaveLength(32);
    expect(figure?.querySelectorAll("ul.uc-sr li")).toHaveLength(8);
  });

  it("omits data-dim when no highlight is set", () => {
    const reading = readChart({ kind: "groupedBar", series: REVENUE_SERIES, points: REVENUE_POINTS });
    const { figure } = drawMulti({ reading, width: 680 });
    expect(figure?.querySelectorAll("[data-dim]")).toHaveLength(0);
  });
});

describe("MultiSeriesBarChart: stackedBar", () => {
  it("renders horizontal 100% proportion bars with inline % labels on wide panes and quiet tiny-slice sub-lines on narrow panes", () => {
    const reading = readChart({
      kind: "stackedBar",
      series: TICKET_SERIES,
      points: TICKET_POINTS,
      highlight: "Q3",
    });

    // Desktop 648px: all 4 segments (including 9% = ~58px >= 36px) show inline % labels and no sub-line
    const desktop = drawMulti({ reading, width: 648, unit: "tickets", caption: "Support queue export" });
    expect(desktop.figure?.getAttribute("data-kind")).toBe("stackedBar");
    expect(desktop.figure?.getAttribute("data-layout")).toBe("stacked");
    expect(desktop.figure?.querySelectorAll(".uc-stack-row")).toHaveLength(4);
    expect(desktop.texts(".uc-stack-total")).toEqual(["720 tickets", "810 tickets", "890 tickets", "820 tickets"]);
    const firstRowSegs = [...(desktop.figure?.querySelectorAll(".uc-stack-row:first-child .uc-stack-seg") ?? [])];
    expect(firstRowSegs.map((s) => s.textContent)).toEqual(["44%", "28%", "19%", "9%"]);
    expect(desktop.figure?.querySelectorAll(".uc-stack-sub")).toHaveLength(0);

    // Highlight dimming on stacked rows: only Q3 (index 2) is undimmed
    const rowDims = [...(desktop.figure?.querySelectorAll(".uc-stack-row") ?? [])].map((row) =>
      row.hasAttribute("data-dim"),
    );
    expect(rowDims).toEqual([true, true, false, true]);
    desktop.unmount();

    // Narrow 328px (~360px pane inside card padding): 9% segment (~29px < 36px) omits inline text and emits .uc-stack-sub
    const narrow = drawMulti({ reading, width: 328, unit: "tickets" });
    const narrowFirstSegs = [...(narrow.figure?.querySelectorAll(".uc-stack-row:first-child .uc-stack-seg") ?? [])];
    expect(narrowFirstSegs.map((s) => s.textContent)).toEqual(["44%", "28%", "19%", ""]);
    expect(narrow.texts(".uc-stack-sub")).toEqual(["Voice 9%", "Voice 9%", "Voice 9%", "Voice 9%"]);
  });

  it("omits right-aligned category totals and SR parenthetical totals when unit is '%'", () => {
    const reading = readChart({
      kind: "stackedBar",
      series: ["Yes", "No"],
      points: [
        { label: "Team A", values: [62, 38] },
        { label: "Team B", values: [45, 55] },
      ],
    });
    const { figure } = drawMulti({ reading, width: 600, unit: "%" });
    expect(figure?.querySelectorAll(".uc-stack-total")).toHaveLength(0);
    const srItems = [...(figure?.querySelectorAll("ul.uc-sr li") ?? [])].map((li) => li.textContent);
    expect(srItems).toEqual(["Team A: Yes 62%, No 38%", "Team B: Yes 45%, No 55%"]);
  });

  it("skips 0% segments cleanly (no phantom flex gap) while preserving 0% in .uc-sr and handles the dense 12x5 cap", () => {
    const reading = readChart({
      kind: "stackedBar",
      series: ["A", "B", "C", "D", "E"],
      points: Array.from({ length: 12 }, (_, i) => ({
        label: `Cat ${i + 1}`,
        values: i === 0 ? [50, 50, 0, 0, 0] : [45, 25, 18, 9, 3],
      })),
    });
    const { figure } = drawMulti({ reading, width: 360 });
    expect(figure?.querySelectorAll(".uc-stack-row")).toHaveLength(12);
    // First row has two 50% segments and three 0% segments -> only 2 .uc-stack-seg elements rendered
    const row0Segs = [...(figure?.querySelectorAll(".uc-stack-row:first-child .uc-stack-seg") ?? [])];
    expect(row0Segs).toHaveLength(2);
    expect(row0Segs.map((s) => s.getAttribute("data-series"))).toEqual(["0", "1"]);
    // Yet .uc-sr lists every series including 0%
    expect(figure?.querySelector("ul.uc-sr li:first-child")?.textContent).toBe(
      "Cat 1: A 50%, B 50%, C 0%, D 0%, E 0% (100)",
    );
    // Rows 2..12 have 9% and 3% slices (<36px at 360px) listed cleanly in .uc-stack-sub
    expect(figure?.querySelectorAll(".uc-stack-sub")).toHaveLength(11);
    expect(figure?.querySelector(".uc-stack-sub")?.textContent).toBe("D 9% · E 3%");
  });
});

describe("MultiSeriesBarChart: empty and null guards", () => {
  it("returns null when groups are empty, series has fewer than 2 items, or reading kind is not multi-series", () => {
    const emptyGrouped = readChart({ kind: "groupedBar", series: ["A", "B"], points: [] });
    const emptyStacked = readChart({ kind: "stackedBar", series: ["A", "B"], points: [] });
    const singleBar = readChart({ kind: "bar", points: [{ label: "A", value: 10 }] });

    expect(render(<GroupedBarChart reading={emptyGrouped} />).container.innerHTML).toBe("");
    expect(render(<StackedBarChart reading={emptyStacked} />).container.innerHTML).toBe("");
    expect(render(<MultiSeriesBarChart reading={emptyGrouped} />).container.innerHTML).toBe("");
    expect(render(<MultiSeriesBarChart reading={singleBar} />).container.innerHTML).toBe("");
  });
});

describe("bars-multi.css partial hygiene (ready for S6 fold into components.css & motion.css)", () => {
  const partialPath = path.resolve(__dirname, "../styles/partials/bars-multi.css");
  const partialRaw = readFileSync(partialPath, "utf8");
  const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "");
  const partial = stripComments(partialRaw);
  const [compPart, motionPart = ""] = partialRaw.split("/* === motion.css === */");
  const compCss = stripComments(compPart);
  const motionCss = stripComments(motionPart);

  function extractRules(text: string, context = ""): Array<{ context: string; selector: string; body: string }> {
    const out: Array<{ context: string; selector: string; body: string }> = [];
    let index = 0;
    for (;;) {
      const open = text.indexOf("{", index);
      if (open < 0) return out;
      const head = text.slice(index, open).trim().replace(/\s+/g, " ");
      let depth = 1;
      let cursor = open + 1;
      for (; depth > 0; cursor += 1) {
        if (text[cursor] === "{") depth += 1;
        if (text[cursor] === "}") depth -= 1;
      }
      const body = text.slice(open + 1, cursor - 1);
      if (/^@(media|container|supports)/.test(head)) out.push(...extractRules(body, head));
      else if (!head.startsWith("@keyframes")) out.push({ context, selector: head, body });
      index = cursor;
    }
  }

  it("passes cards.test.ts invariants: .ui-card scoped, --uc-* tokens only, zero raw hex, zero transition:all/will-change/opacity-dimming, zero duplicate selectors", () => {
    expect(partialRaw.trimStart().startsWith("/*")).toBe(true);
    expect(partialRaw.slice(0, partialRaw.indexOf("*/"))).toMatch(/Owns /);

    // Zero raw hex, zero @import, zero unprefixed app vars, zero transition:all, zero will-change, zero infinite
    expect(partial).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(partial).not.toMatch(/@import\b/);
    expect(partial.match(/var\(--(?!uc-)[a-z0-9-]+/g) ?? []).toEqual([]);
    expect(partial).not.toMatch(/transition:\s*all/);
    expect(partial).not.toMatch(/will-change/);
    expect(partial).not.toMatch(/animation:[^;]*infinite/);
    // No transition in components section
    expect(compCss).not.toMatch(/transition/);

    const partialRules = extractRules(partial);
    expect(partialRules.length).toBeGreaterThan(15);
    for (const rule of partialRules) {
      for (const part of rule.selector.split(/,(?![^(]*\))/)) {
        expect(part.trim(), rule.selector).toMatch(/\.ui-card/);
      }
      // No fractional opacity dimming outside keyframes
      expect(rule.body.match(/^\s*opacity:\s*0?\.\d+;/gm) ?? [], rule.selector).toEqual([]);
    }

    // No selector duplicates against existing components.css or motion.css
    const existingComp = extractRules(
      stripComments(readFileSync(path.resolve(__dirname, "../styles/components.css"), "utf8")),
    );
    const existingMotion = extractRules(
      stripComments(readFileSync(path.resolve(__dirname, "../styles/motion.css"), "utf8")),
    );
    const compKeys = new Set(existingComp.map((r) => `${r.context} ${r.selector}`));
    const motionKeys = new Set(existingMotion.map((r) => `${r.context} ${r.selector}`));
    for (const rule of extractRules(compCss)) {
      const key = `${rule.context} ${rule.selector}`;
      expect(compKeys.has(key), `duplicate in components.css: ${key}`).toBe(false);
      compKeys.add(key);
    }
    for (const rule of extractRules(motionCss)) {
      const key = `${rule.context} ${rule.selector}`;
      expect(motionKeys.has(key), `duplicate in motion.css: ${key}`).toBe(false);
      motionKeys.add(key);
    }

    // Every uc-* class styled in bars-multi.css is drawn literally in chart-bars-multi.tsx
    const componentSource = readFileSync(path.resolve(__dirname, "chart-bars-multi.tsx"), "utf8");
    const classes = [...new Set([...partial.matchAll(/\.(uc-[a-z0-9-]+)/g)].map((m) => m[1]))];
    const dead = classes.filter((name) => !new RegExp(`["'\` ]${name}["'\` ]`).test(componentSource));
    expect(dead).toEqual([]);

    // Reduced motion turns off stacked bar entrance wipe
    expect(motionCss).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\.uc-stack-bar[\s\S]*animation:\s*none/);
  });
});
