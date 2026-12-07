/**
 * Chart (DECISIONS 92): bars or a line drawn as plain SVG, every point it is given, laid out for the room it has, its
 * values given to a screen reader as a list with the caption, and a draw-in that only a card arriving after load runs.
 *
 * jsdom lays nothing out, so the browser's part is stood in for: the chart's room is whatever the test sets, and the
 * observer reports a size change when the test says the browser would.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, render, screen, within } from "@testing-library/react";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";
import Chart, { type ChartProps } from "./Chart";
import { host } from "./test-host";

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

/** The browser's report after a layout that changed the watched boxes. */
function report() {
  act(() => {
    for (const { callback, targets, observer } of [...observers]) {
      if (targets.size) callback([...targets].map((target) => ({ target }) as ResizeObserverEntry), observer);
    }
  });
}

/** The chart's room: a desktop reply's width, or a phone's. */
let room = 680;
const original = { observer: globalThis.ResizeObserver, clientWidth: Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth") };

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

const SPENDING = [
  { label: "Rent", value: 1100 },
  { label: "Groceries", value: 412.5 },
  { label: "Eating out", value: 186 },
  { label: "Transport", value: 94 },
  { label: "Bills", value: 158 },
  { label: "Fun", value: 120 },
];
const SCORES = Array.from({ length: 10 }, (_, i) => ({ label: `S${i + 1}`, value: [55, 60, 58, 66, 70, 68, 75, 80, 78, 86][i] }));

function draw(props: Partial<ChartProps> & Pick<ChartProps, "kind" | "points">) {
  const out = render(<Chart {...host()} {...props} />);
  const figure = out.container.querySelector("figure.uc-chart") as HTMLElement;
  const texts = (selector: string) => [...figure.querySelectorAll(selector)].map((node) => node.textContent);
  return { ...out, figure, texts };
}

describe("Chart: bars", () => {
  it("stands six categories as columns at a desktop's width, a value over each bar in the reader's figures and the unit", () => {
    const { figure, texts } = draw({ kind: "bar", points: SPENDING, unit: "£" });
    expect(figure.getAttribute("data-layout")).toBe("columns");
    expect(figure.querySelectorAll("path.uc-chart-bar")).toHaveLength(6);
    expect(texts("text.uc-chart-value")).toEqual(["£1,100", "£412.50", "£186", "£94", "£158", "£120"]);
    expect(texts("text:not([class])")).toEqual(SPENDING.map((point) => point.label));
    // The tallest bar reaches the top of the plot; each stands on the one baseline.
    const base = Number(figure.querySelector("line.uc-chart-base")?.getAttribute("y1"));
    const ends = [...figure.querySelectorAll("path.uc-chart-bar")].map((bar) => Number(/L\S+ (\S+)Q/.exec(bar.getAttribute("d") ?? "")?.[1]));
    expect(Math.min(...ends)).toBeLessThan(30);
    expect(ends.every((end) => end < base)).toBe(true);
  });

  it("lays each bar along a row under its label when the labels do not fit a column: a phone, or long options", () => {
    room = 358;
    const { figure, texts } = draw({ kind: "bar", points: SPENDING, unit: "£" });
    expect(figure.getAttribute("data-layout")).toBe("rows");
    expect(texts("text.uc-chart-name")).toEqual(SPENDING.map((point) => point.label));
    room = 680;
    const options = ["Keep the Friday stand-up as it is", "Move it to Monday morning", "Make it a written update", "Drop it"];
    const poll = draw({ kind: "bar", points: options.map((label, i) => ({ label, value: 7 - i * 2 })) });
    expect(poll.figure.getAttribute("data-layout")).toBe("rows");
    expect(draw({ kind: "bar", points: options.slice(1, 3).map((label, i) => ({ label, value: i })) }).figure.getAttribute("data-layout")).toBe("columns");
  });

  it("goes back to columns when the room grows, measured again on a resize", () => {
    room = 358;
    const { figure } = draw({ kind: "bar", points: SPENDING });
    expect(figure.getAttribute("data-layout")).toBe("rows");
    room = 680;
    report();
    expect(figure.getAttribute("data-layout")).toBe("columns");
    expect(figure.querySelector("svg")?.getAttribute("viewBox")).toMatch(/^0 0 680 /);
  });

  it("draws the highlighted bar in the full colour and its siblings fainter; no highlight, all full", () => {
    const marked = draw({ kind: "bar", points: SPENDING, highlight: "Groceries" }).figure;
    const dim = [...marked.querySelectorAll("path.uc-chart-bar")].map((bar) => bar.hasAttribute("data-dim"));
    expect(dim).toEqual([true, false, true, true, true, true]);
    const plain = draw({ kind: "bar", points: SPENDING }).figure;
    expect(plain.querySelectorAll("[data-dim]")).toHaveLength(0);
  });

  it("draws every bar it is given, a dozen of them, and grows a bar below zero downward from the baseline", () => {
    const twelve = Array.from({ length: 12 }, (_, i) => ({ label: `M${i + 1}`, value: i - 3 }));
    const { figure } = draw({ kind: "bar", points: twelve });
    expect(figure.querySelectorAll("path.uc-chart-bar")).toHaveLength(12);
    const base = Number(figure.querySelector("line.uc-chart-base")?.getAttribute("y1"));
    const first = Number(/L\S+ (\S+)Q/.exec(figure.querySelector("path.uc-chart-bar")?.getAttribute("d") ?? "")?.[1]);
    expect(first).toBeGreaterThan(base);
  });
});

describe("Chart: a line", () => {
  it("draws quiz scores over ten sessions as one line over round gridlines spanning the scores, the last point dotted with its value", () => {
    const { figure, texts } = draw({ kind: "line", points: SCORES, unit: "%" });
    expect(figure.getAttribute("data-layout")).toBe("line");
    const lines = figure.querySelectorAll("path.uc-chart-line");
    expect(lines).toHaveLength(1);
    expect(lines[0].getAttribute("d")?.match(/[ML]/g)).toHaveLength(10);
    expect(texts("text.uc-chart-tick")).toEqual(["50%", "60%", "70%", "80%", "90%"]);
    expect(figure.querySelectorAll("circle.uc-chart-dot")).toHaveLength(1);
    expect(texts("text.uc-chart-value")).toEqual(["86%"]);
    expect(texts("text:not([class])").at(-1)).toBe("S10");
  });

  it("dots the highlighted point too, its value over it", () => {
    const { figure, texts } = draw({ kind: "line", points: SCORES, unit: "%", highlight: "S5" });
    expect(figure.querySelectorAll("circle.uc-chart-dot")).toHaveLength(2);
    expect(texts("text.uc-chart-value")).toEqual(["70%", "86%"]);
  });

  it("starts a line from zero when its values sit near it", () => {
    const { texts } = draw({ kind: "line", points: [{ label: "Mon", value: 2 }, { label: "Tue", value: 9 }, { label: "Wed", value: 14 }] });
    expect(texts("text.uc-chart-tick")[0]).toBe("0");
  });

  it("draws every point of a long line and labels only as many as fit along the bottom, the last always", () => {
    room = 358;
    const days = Array.from({ length: 60 }, (_, i) => ({ label: `${i + 1} Oct`, value: 100 + (i % 7) * 10 }));
    const { figure, texts } = draw({ kind: "line", points: days });
    expect(figure.querySelector("path.uc-chart-line")?.getAttribute("d")?.match(/[ML]/g)).toHaveLength(60);
    const labels = texts("text:not([class])");
    expect(labels.length).toBeGreaterThan(2);
    expect(labels.length).toBeLessThan(10);
    expect(labels[0]).toBe("1 Oct");
    expect(labels.at(-1)).toBe("60 Oct");
  });
});

describe("Chart: a second series on a line (lanes/chart.md)", () => {
  const SAM = SCORES.map((point, i) => ({ label: point.label, value: [64, 66, 61, 69, 71, 70, 72, 74, 77, 79][i] }));
  const two = (more: Partial<ChartProps> = {}) => draw({ kind: "line", points: SCORES, compare: SAM, series: ["You", "Sam"], unit: "%", ...more });
  const values = (figure: HTMLElement) =>
    [...figure.querySelectorAll("text.uc-chart-value")].map((node) => ({ text: node.textContent, y: Number(node.getAttribute("y")), second: node.hasAttribute("data-compare") }));
  const dotY = (figure: HTMLElement, second: boolean) => Number(figure.querySelector(`circle.uc-chart-dot${second ? "[data-compare]" : ":not([data-compare])"}`)?.getAttribute("cy"));

  it("draws two people's scores as two lines, the second marked apart by its own path, a hollow dot and the legend's two names", () => {
    const { figure } = two();
    const first = figure.querySelector("path.uc-chart-line:not([data-compare])");
    const second = figure.querySelector("path.uc-chart-line[data-compare]");
    expect(first?.getAttribute("d")?.match(/[ML]/g)).toHaveLength(10);
    expect(second?.getAttribute("d")?.match(/[ML]/g)).toHaveLength(10);
    // Only the first draws along its length; the second keeps its dashes (motion.css wipes it in).
    expect(first?.getAttribute("pathLength")).toBe("1");
    expect(second?.hasAttribute("pathLength")).toBe(false);
    expect([...figure.querySelectorAll(".uc-chart-legend span")].map((span) => [span.textContent, span.hasAttribute("data-compare")])).toEqual([
      ["You", false],
      ["Sam", true],
    ]);
    expect(figure.querySelector(".uc-chart-legend")?.getAttribute("aria-hidden")).toBe("true");
    expect(figure.querySelectorAll("circle.uc-chart-dot")).toHaveLength(2);
    expect(figure.querySelectorAll("circle.uc-chart-dot[data-compare]")).toHaveLength(1);
  });

  it("writes the higher value over its dot and the lower under its own, so the two never meet, either way round", () => {
    const ahead = values(two().figure);
    expect(ahead.map(({ text, second }) => [text, second])).toEqual([
      ["86%", false],
      ["79%", true],
    ]);
    const { figure } = two();
    expect(ahead[0].y).toBeLessThan(dotY(figure, false));
    expect(ahead[1].y).toBeGreaterThan(dotY(figure, true));
    const behind = two({ compare: SAM.map((point) => ({ ...point, value: point.value + 20 })) });
    const swapped = values(behind.figure);
    expect(swapped[0].y).toBeGreaterThan(dotY(behind.figure, false));
    expect(swapped[1].y).toBeLessThan(dotY(behind.figure, true));
  });

  it("dots both lines at the highlighted label too, with both values", () => {
    const { figure } = two({ highlight: "S6" });
    expect(figure.querySelectorAll("circle.uc-chart-dot[data-compare]")).toHaveLength(2);
    expect(values(figure).map(({ text }) => text)).toEqual(["68%", "70%", "86%", "79%"]);
  });

  it("breaks the second line where it has no value, and starts again after the gap", () => {
    const gaps = [SAM[0], SAM[1], SAM[2], SAM[6], SAM[7]];
    const { figure } = two({ compare: gaps, highlight: "S5" });
    const d = figure.querySelector("path.uc-chart-line[data-compare]")?.getAttribute("d") ?? "";
    expect(d.match(/M/g)).toHaveLength(2);
    expect(d.match(/L/g)).toHaveLength(3);
    // No second value at a label the second line has none for (S5, S10): one value, one dot each.
    expect(values(figure).map(({ text }) => text)).toEqual(["70%", "86%"]);
    expect(figure.querySelectorAll("circle.uc-chart-dot[data-compare]")).toHaveLength(0);
  });

  it("spans the gridlines over both lines, and moves the labels along the bottom down a line for a value under its dot", () => {
    const low = draw({ kind: "line", points: SCORES, compare: SCORES.map((point) => ({ ...point, value: point.value - 10 })), series: ["You", "Sam"], unit: "%" });
    // The first alone runs over 50% to 90%; the second's 45% takes the gridlines down to 40%.
    expect(low.texts("text.uc-chart-tick")).toEqual(["40%", "60%", "80%", "100%"]);
    const one = draw({ kind: "line", points: SCORES, unit: "%" });
    const bottom = (figure: HTMLElement) => Number(figure.querySelector("text:not([class])")?.getAttribute("y"));
    expect(bottom(low.figure) - bottom(one.figure)).toBe(16);
    expect(Number(low.figure.querySelector("svg")?.getAttribute("height")) - Number(one.figure.querySelector("svg")?.getAttribute("height"))).toBe(16);
  });

  it("gives a screen reader both lines on each label, by name, the second only where it has a value", () => {
    two({ compare: SAM.slice(0, 2) });
    const items = within(screen.getByRole("figure")).getAllByRole("listitem").map((item) => item.textContent);
    expect(items.slice(0, 3)).toEqual(["S1: You 55%, Sam 64%", "S2: You 60%, Sam 66%", "S3: You 58%"]);
  });

  it("draws one series on bars, and none without the two names", () => {
    const bars = draw({ kind: "bar", points: SPENDING, compare: SPENDING, series: ["September", "August"] }).figure;
    expect(bars.querySelector(".uc-chart-legend")).toBeNull();
    expect(bars.querySelectorAll("path.uc-chart-bar")).toHaveLength(SPENDING.length);
    const unnamed = draw({ kind: "line", points: SCORES, compare: SAM }).figure;
    expect(unnamed.querySelectorAll("path.uc-chart-line")).toHaveLength(1);
    expect(unnamed.querySelector(".uc-chart-legend")).toBeNull();
  });

  it("wears its own colour, a dash and hollow dots (components.css), the colour set for each theme (tokens.css)", () => {
    const strip = (file: string) => readFileSync(path.resolve(__dirname, `../styles/${file}`), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const css = strip("components.css");
    const block = (selector: string) => {
      const at = css.indexOf(`${selector} {`);
      expect(at, selector).toBeGreaterThanOrEqual(0);
      return css.slice(at, css.indexOf("}", at));
    };
    expect(block(".ui-card .uc-chart-line[data-compare]")).toMatch(/stroke: var\(--uc-compare\);\s*stroke-dasharray: \d+ \d+;/);
    expect(block(".ui-card .uc-chart-dot[data-compare]")).toMatch(/fill: var\(--uc-bg\);\s*stroke: var\(--uc-compare\);/);
    expect(block(".ui-card .uc-chart-legend [data-compare]::before")).toMatch(/repeating-linear-gradient\(90deg, var\(--uc-compare\)/);
    // Both themes set it, and neither to the brand.
    const tokens = strip("tokens.css");
    const light = tokens.slice(tokens.indexOf(".ui-card {"), tokens.indexOf("}", tokens.indexOf(".ui-card {")));
    const dark = tokens.slice(tokens.indexOf('[data-theme="dark"] .ui-card {'), tokens.indexOf("}", tokens.indexOf('[data-theme="dark"] .ui-card {')));
    expect(light).toMatch(/--uc-compare: rgb\(235 104 52\);/);
    expect(dark).toMatch(/--uc-compare: rgb\(217 89 38\);/);
  });
});

describe("Chart: for a screen reader", () => {
  it("hides the drawing and gives the values as a list, each with its unit, then the caption", () => {
    draw({ kind: "line", points: SCORES.slice(0, 2), unit: "%", caption: "Your last two sessions" });
    // A browser names the figure by its figcaption (HTML-AAM); jsdom's name computation does not, so the caption is read here.
    const figure = screen.getByRole("figure");
    expect(figure.querySelector("figcaption")?.textContent).toBe("Your last two sessions");
    expect(figure.lastElementChild?.tagName).toBe("FIGCAPTION");
    expect(figure.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    const items = within(figure).getAllByRole("listitem").map((item) => item.textContent);
    expect(items).toEqual(["S1: 55%", "S2: 60%"]);
    expect(within(figure).getByRole("list").className).toBe("uc-sr");
  });

  it("draws nothing for no points", () => {
    const { container } = render(<Chart {...host()} kind="bar" points={[]} />);
    expect(container.innerHTML).toBe("");
  });
});

describe("Chart's draw-in (motion.css)", () => {
  const motion = readFileSync(path.resolve(__dirname, "../styles/motion.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const seconds = (rule: string) => [...rule.matchAll(/(\d*\.?\d+)s/g)].reduce((sum, match) => sum + Number(match[1]), 0);
  const rule = (selector: string) => {
    const at = motion.indexOf(selector);
    expect(at, selector).toBeGreaterThanOrEqual(0);
    return motion.slice(motion.indexOf("{", at), motion.indexOf("}", at));
  };

  it("runs only in a card that arrives after load, each part done within 300 ms, and not at all under reduced motion", () => {
    for (const selector of [
      '[data-entrance="move"] .uc-chart-grow[data-axis="y"]',
      '[data-entrance="move"] .uc-chart-grow[data-axis="x"]',
      '[data-entrance="move"] .uc-chart-line:not([data-compare])',
      '[data-entrance="move"] .uc-chart-line[data-compare]',
      '[data-entrance="move"] .uc-chart-late',
    ]) {
      const body = rule(selector);
      expect(body).toMatch(/animation: uc-chart-/);
      expect(seconds(body)).toBeLessThanOrEqual(0.3);
    }
    const reduced = motion.slice(motion.lastIndexOf("@media (prefers-reduced-motion: reduce)"));
    expect(reduced).toMatch(/\.uc-chart-grow, \.uc-chart-line, \.uc-chart-late\) \{\s*animation: none;/);
    expect(motion).not.toMatch(/uc-chart[^{]*\{[^}]*infinite/);
    // The drawing dash covers the first line only: on the second it would hide the dashes for good once drawn.
    expect(rule('[data-entrance="move"] .uc-chart-line:not([data-compare])')).toMatch(/stroke-dasharray: 1;/);
    expect(rule('[data-entrance="move"] .uc-chart-line[data-compare]')).not.toMatch(/stroke-dasharray/);
    expect(rule('[data-entrance="move"] .uc-chart-line[data-compare]')).toMatch(/animation: uc-chart-wipe /);
    expect(motion).toMatch(/@keyframes uc-chart-wipe \{\s*from \{\s*clip-path: inset\(0 100% 0 0\) view-box;/);
  });

  it("grows the bars from their own baseline", () => {
    const { figure } = draw({ kind: "bar", points: SPENDING });
    const base = Number(figure.querySelector("line.uc-chart-base")?.getAttribute("y1"));
    const origin = (figure.querySelector(".uc-chart-grow") as SVGGElement).style.transformOrigin;
    expect(Math.abs(Number(/([\d.]+)px$/.exec(origin)?.[1]) - base)).toBeLessThanOrEqual(1);
  });
});

describe("Chart through the real surface", () => {
  const spec = {
    version: A2UI_VERSION,
    root: "root",
    components: [{ id: "root", component: "Chart", kind: "bar", points: { path: "/votes" }, unit: "votes", highlight: { path: "/leader" } }],
  } as CardSpec;
  const record = (data: Record<string, unknown>, revision = 1): CardRecord => ({
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_chart0000000000000001",
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: "Where for lunch",
    spec,
    data,
    finalActions: [],
    wait: false,
    round: 1,
    revision,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-10-11T00:00:00.000Z",
    updatedAt: "2026-10-11T00:00:00.000Z",
    answeredEntryId: null,
  });
  const VOTES = [
    { label: "Thai", value: 4 },
    { label: "Pizza", value: 6 },
    { label: "Sushi", value: 3 },
    { label: "Tacos", value: 2 },
  ];

  it("binds the points and the highlight, and a ui_update to the data moves a tally", async () => {
    const { container, rerender } = render(<UiSurface card={record({ votes: VOTES, leader: "Pizza" })} onAction={() => {}} live />);
    const values = () => [...container.querySelectorAll("text.uc-chart-value")].map((node) => node.textContent);
    await screen.findByRole("figure");
    expect(values()).toEqual(["4 votes", "6 votes", "3 votes", "2 votes"]);
    expect([...container.querySelectorAll("path.uc-chart-bar")].map((bar) => bar.hasAttribute("data-dim"))).toEqual([true, false, true, true]);
    rerender(<UiSurface card={record({ votes: [{ label: "Thai", value: 7 }, ...VOTES.slice(1)], leader: "Thai" }, 2)} onAction={() => {}} live />);
    expect(values()[0]).toBe("7 votes");
    expect([...container.querySelectorAll("path.uc-chart-bar")].map((bar) => bar.hasAttribute("data-dim"))).toEqual([false, true, true, true]);
    expect(container.querySelector('[data-ui-cards="diagnostics"]')).toBeNull();
  });

  it("binds a line's second series, drawn and read with both names, and a ui_update to the data moves it", async () => {
    const months = ["Jan", "Feb", "Mar"];
    const years: CardSpec = {
      ...spec,
      components: [{ id: "root", component: "Chart", kind: "line", unit: "£", points: { path: "/thisYear" }, compare: { path: "/lastYear" }, series: ["This year", "Last year"] }],
    } as CardSpec;
    const data = (march: number) => ({
      thisYear: months.map((label, i) => ({ label, value: [1180, 1040, 1105][i] })),
      lastYear: months.map((label, i) => ({ label, value: [1210, 1010, march][i] })),
    });
    const { container, rerender } = render(<UiSurface card={{ ...record(data(1160)), spec: years }} onAction={() => {}} live />);
    const figure = await screen.findByRole("figure");
    expect(container.querySelectorAll("path.uc-chart-line[data-compare]")).toHaveLength(1);
    expect(within(figure).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "Jan: This year £1,180, Last year £1,210",
      "Feb: This year £1,040, Last year £1,010",
      "Mar: This year £1,105, Last year £1,160",
    ]);
    rerender(<UiSurface card={{ ...record(data(990), 2), spec: years }} onAction={() => {}} live />);
    expect(within(figure).getAllByRole("listitem").at(-1)?.textContent).toBe("Mar: This year £1,105, Last year £990");
    expect(container.querySelector('[data-ui-cards="diagnostics"]')).toBeNull();
  });
});

/**
 * The recheck of the live check on mai (2026-10-12, R38 and R40): the two cards mai stored, drawn at a phone's room and a
 * desktop's. A value's words are reckoned here on their own (7 px a character at 12 px, from 9 px over the baseline to
 * 3 px under it, the glyphs of a value), not with the view's own reckoning, and every segment of both lines is read
 * from the drawn paths.
 */
describe("Chart: values clear of the lines, and a lone point drawn (live check 2026-10-12, R38 and R40)", () => {
  const PRIYA = [52, 58, 61, 57, 66, 70, 68, 74, 79, 83].map((value, i) => ({ label: `S${i + 1}`, value }));
  const TOMASZ = [64, 60, 63, undefined, 69, 65, undefined, 71, 72, 76].flatMap((value, i) => (value === undefined ? [] : [{ label: `S${i + 1}`, value }]));
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep"];
  const THIS_YEAR = [1412, 1240.5, 1105, 1330, 1198, 1520, 1610, 1785, 1262].map((value, i) => ({ label: MONTHS[i], value }));
  const LAST_YEAR = [1288, undefined, 1160, 1275, 1402, 1345, 1490, 1560, 1318].flatMap((value, i) => (value === undefined ? [] : [{ label: MONTHS[i], value }]));
  const CHARTS: Array<[string, Partial<ChartProps> & Pick<ChartProps, "kind" | "points">]> = [
    ["scores", { kind: "line", points: PRIYA, compare: TOMASZ, series: ["Priya", "Tomasz"], unit: "/100", highlight: "S5" }],
    ["spending", { kind: "line", points: THIS_YEAR, compare: LAST_YEAR, series: ["2026", "2025"], unit: "£", highlight: "Jul" }],
    ["one line", { kind: "line", points: THIS_YEAR, unit: "£", highlight: "Aug" }],
  ];

  /** Every segment of a drawn path, `[x1, y1, x2, y2]`, a moveto starting afresh. */
  const segments = (d: string) => {
    const out: number[][] = [];
    let at: number[] | null = null;
    for (const [, command, x, y] of d.matchAll(/([ML])\s*(-?[\d.]+)[ ,](-?[\d.]+)/g)) {
      const next = [Number(x), Number(y)];
      if (command === "L" && at) out.push([...at, ...next]);
      at = next;
    }
    return out;
  };
  /** A value's glyphs as a box, from its x, its baseline and its anchor. */
  const glyphs = (text: SVGTextElement) => {
    const x = Number(text.getAttribute("x"));
    const y = Number(text.getAttribute("y"));
    const width = (text.textContent ?? "").length * 7;
    const anchor = text.getAttribute("text-anchor");
    const left = anchor === "end" ? x - width : anchor === "middle" ? x - width / 2 : x;
    return { left, right: left + width, top: y - 9, bottom: y + 3 };
  };
  /** Whether a segment passes through a box, its 2 px stroke with it: sampled every 0.25 px along it. */
  const through = ([x1, y1, x2, y2]: number[], box: ReturnType<typeof glyphs>) => {
    const steps = Math.ceil(Math.hypot(x2 - x1, y2 - y1) * 4);
    for (let s = 0; s <= steps; s += 1) {
      const x = x1 + ((x2 - x1) * s) / steps;
      const y = y1 + ((y2 - y1) * s) / steps;
      if (x >= box.left - 1 && x <= box.right + 1 && y >= box.top - 1 && y <= box.bottom + 1) return true;
    }
    return false;
  };

  /** The mask's cuts round the values, as boxes. */
  const cutsOf = (figure: HTMLElement) =>
    [...figure.querySelectorAll("mask rect")].slice(1).map((rect) => {
      const left = Number(rect.getAttribute("x"));
      const top = Number(rect.getAttribute("y"));
      return { left, top, right: left + Number(rect.getAttribute("width")), bottom: top + Number(rect.getAttribute("height")) };
    });

  for (const width of [358, 680]) {
    for (const [name, props] of CHARTS) {
      it(`draws no line through a value of the ${name} chart at ${width} px: a line under a value's words is cut out under its box`, () => {
        room = width;
        const { figure } = draw(props);
        const lines = [...figure.querySelectorAll("path.uc-chart-line")].flatMap((path) => segments(path.getAttribute("d") ?? ""));
        const cuts = cutsOf(figure);
        const inside = (box: { left: number; right: number; top: number; bottom: number }, x: number, y: number) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
        const drawnThrough = [...figure.querySelectorAll<SVGTextElement>("text.uc-chart-value")]
          .filter((text) => {
            const g = glyphs(text);
            const box = { left: g.left - 1, right: g.right + 1, top: g.top - 1, bottom: g.bottom + 1 };
            return lines.some(([x1, y1, x2, y2]) => {
              const steps = Math.ceil(Math.hypot(x2 - x1, y2 - y1) * 4);
              return Array.from({ length: steps + 1 }, (_, s) => [x1 + ((x2 - x1) * s) / steps, y1 + ((y2 - y1) * s) / steps]).some(([x, y]) => inside(box, x, y) && !cuts.some((cut) => inside(cut, x, y)));
            });
          })
          .map((text) => text.textContent);
        expect(drawnThrough).toEqual([]);
      });
    }
  }

  it("places every value clear of both lines where there is room, and only the spending's September 2025 under a cut", () => {
    for (const width of [358, 680]) {
      room = width;
      const crossed = CHARTS.map(([, props]) => {
        const { figure } = draw(props);
        const lines = [...figure.querySelectorAll("path.uc-chart-line")].flatMap((path) => segments(path.getAttribute("d") ?? ""));
        return [...figure.querySelectorAll<SVGTextElement>("text.uc-chart-value")].filter((text) => lines.some((segment) => through(segment, glyphs(text)))).map((text) => text.textContent);
      });
      // Both lines come down steeply into September from August's peaks, the first from the upper left of the second's
      // dot too: no place over that dot is clear, so £1,318 keeps it and its box cuts the two lines under it.
      expect(crossed, `${width} px`).toEqual([[], ["£1,318"], []]);
    }
  });

  it("still writes the higher value over its dot and the lower under its own, after moving them clear", () => {
    for (const width of [358, 680]) {
      room = width;
      const { figure } = draw(CHARTS[0][1]);
      const value = (text: string) => Number([...figure.querySelectorAll("text.uc-chart-value")].find((node) => node.textContent === text)?.getAttribute("y"));
      const dot = (second: boolean, at: number) => [...figure.querySelectorAll(`circle.uc-chart-dot${second ? "[data-compare]" : ":not([data-compare])"}`)].map((node) => Number(node.getAttribute("cy")))[at];
      // S10: Priya 83 over Tomasz 76; S5: Tomasz 69 over Priya 66.
      expect(value("83 /100")).toBeLessThan(dot(false, 1));
      expect(value("76 /100")).toBeGreaterThan(dot(true, 1));
      expect(value("69 /100")).toBeLessThan(dot(true, 0));
      expect(value("66 /100")).toBeGreaterThan(dot(false, 0));
    }
  });

  it("writes a value over its dot at its own place, 10 px over it, a peak on the top gridline too: nothing crosses it or is cut by it", () => {
    // The skeptic's cases (2026-10-12): a value's own dot kept its first place over the dot from it, so every value over
    // a dot went 4 px further out, and one on the top gridline (a round peak: 100 /100, 100%) fell under its dot, into
    // the line, its box cutting the line. 97 /100 is a value over its dot below the top gridline, which runs under its
    // words and so is cut under its box (its backing); the two peaks' boxes are over the top gridline and cut nothing.
    const WEEKS = [60, 72, 80, 90, 100].map((value, i) => ({ label: `W${i + 1}`, value }));
    const cases: Array<[string, Partial<ChartProps> & Pick<ChartProps, "kind" | "points">]> = [
      ["100 /100", { kind: "line", points: WEEKS, unit: "/100" }],
      ["100%", { kind: "line", points: [40, 70, 100, 80, 75, 60].map((value, i) => ({ label: MONTHS[i], value })), unit: "%", highlight: "Mar" }],
      ["97 /100", { kind: "line", points: WEEKS.map((point, i) => (i === 4 ? { ...point, value: 97 } : point)), unit: "/100" }],
    ];
    for (const width of [358, 680]) {
      room = width;
      for (const [text, props] of cases) {
        const { figure, unmount } = draw(props);
        const values = [...figure.querySelectorAll<SVGTextElement>("text.uc-chart-value")];
        const at = values.findIndex((node) => node.textContent === text);
        const dot = [...figure.querySelectorAll("circle.uc-chart-dot")].find((node) => node.getAttribute("cx") === values[at].getAttribute("x"));
        expect(Number(values[at].getAttribute("y")) - Number(dot?.getAttribute("cy")), `${text} at ${width} px`).toBe(-10);
        const lines = [...figure.querySelectorAll("path.uc-chart-line")].flatMap((path) => segments(path.getAttribute("d") ?? ""));
        const gridlines = [...figure.querySelectorAll("line")].map((node) => ["x1", "y1", "x2", "y2"].map((name) => Number(node.getAttribute(name))));
        expect(lines.some((segment) => through(segment, glyphs(values[at]))), `${text} at ${width} px: a line through it`).toBe(false);
        const cut = cutsOf(figure)[at];
        expect([...lines, ...(text === "97 /100" ? [] : gridlines)].some((segment) => through(segment, cut)), `${text} at ${width} px: a line under its cut`).toBe(false);
        unmount();
      }
    }
  });

  it("backs every value with a solid box: the lines and gridlines are drawn under a mask that cuts a box round each value's words", () => {
    for (const width of [358, 680]) {
      room = width;
      const { figure } = draw(CHARTS[1][1]);
      const svg = figure.querySelector("svg") as SVGSVGElement;
      const masked = svg.querySelector("g[mask]");
      const id = /^url\(#(.+)\)$/.exec(masked?.getAttribute("mask") ?? "")?.[1];
      expect(id).toBeTruthy();
      const mask = svg.querySelector(`mask[id="${id}"]`) as SVGMaskElement;
      // The mask's region is the drawing's own box and a tenth round it (the default), which holds every line.
      // Both lines and every gridline are under it; the dots and the values are not.
      expect(masked?.querySelectorAll("path.uc-chart-line")).toHaveLength(2);
      expect(masked?.querySelectorAll("line")).toHaveLength(svg.querySelectorAll("line").length);
      expect(masked?.querySelector("text.uc-chart-value, circle")).toBeNull();
      const [all, ...rest] = [...mask.querySelectorAll("rect")];
      // Everything shows but the cuts: a white sheet over the whole drawing, then a box round each value's words.
      expect([all.getAttribute("x"), all.getAttribute("y"), all.getAttribute("width"), all.getAttribute("height"), all.getAttribute("fill")]).toEqual([null, null, "100%", "100%", "#fff"]);
      const cuts = rest.map((rect) => ({
        left: Number(rect.getAttribute("x")),
        top: Number(rect.getAttribute("y")),
        right: Number(rect.getAttribute("x")) + Number(rect.getAttribute("width")),
        bottom: Number(rect.getAttribute("y")) + Number(rect.getAttribute("height")),
        fill: rect.getAttribute("fill"),
      }));
      const texts = [...figure.querySelectorAll<SVGTextElement>("text.uc-chart-value")];
      expect(cuts).toHaveLength(texts.length);
      texts.forEach((text, i) => {
        const g = glyphs(text);
        expect(cuts[i].fill).toBeNull();
        expect(cuts[i].left <= g.left && cuts[i].right >= g.right && cuts[i].top <= g.top && cuts[i].bottom >= g.bottom, text.textContent ?? "").toBe(true);
      });
    }
    // The per-glyph halo is gone: a value's backing is its box, not a stroke round each figure.
    const css = readFileSync(path.resolve(__dirname, "../styles/components.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const rule = css.slice(css.indexOf(".ui-card .uc-chart .uc-chart-value {"), css.indexOf("}", css.indexOf(".ui-card .uc-chart .uc-chart-value {")));
    expect(rule).not.toMatch(/stroke|paint-order/);
  });

  it("draws a second-series point with no neighbour as its hollow dot: January 2025, with no February after it", () => {
    for (const width of [358, 680]) {
      room = width;
      const { figure } = draw(CHARTS[1][1]);
      const [jan] = segments(figure.querySelector("path.uc-chart-line:not([data-compare])")?.getAttribute("d") ?? "");
      const lone = [...figure.querySelectorAll("circle.uc-chart-dot[data-compare]")].filter((dot) => Number(dot.getAttribute("cx")) === jan[0]);
      expect(lone).toHaveLength(1);
      // Under the first line's January (£1,412) by the drop to £1,288, and at a dot's size.
      expect(Number(lone[0].getAttribute("cy"))).toBeGreaterThan(jan[1]);
      expect(lone[0].getAttribute("r")).toBe("4");
      expect(lone[0].hasAttribute("data-lone")).toBe(true);
    }
  });

  it("draws one dot, not two, at a lone point that is also dotted for its value, and none where the line runs on", () => {
    const { figure } = draw({ ...CHARTS[1][1], compare: LAST_YEAR.filter((point) => point.label !== "Aug"), highlight: undefined });
    // September 2025 stands alone after a gap at August, and is the last label: one hollow dot there, with its value.
    expect(figure.querySelectorAll("circle.uc-chart-dot[data-compare]")).toHaveLength(2);
    expect(figure.querySelectorAll("circle.uc-chart-dot[data-lone]")).toHaveLength(1);
    expect([...figure.querySelectorAll("text.uc-chart-value")].map((node) => node.textContent)).toEqual(["£1,262", "£1,318"]);
    const scores = draw(CHARTS[0][1]).figure;
    expect(scores.querySelectorAll("circle.uc-chart-dot[data-lone]")).toHaveLength(0);
  });
});

describe("Chart: dispatch to groupedBar, stackedBar and sparkline (T-1204)", () => {
  it("dispatches groupedBar through MultiSeriesBarChart with legend, series bars and highlight", () => {
    const { figure } = draw({
      kind: "groupedBar",
      series: ["Direct", "Partner"],
      points: [
        { label: "Q1", values: [42, 28] },
        { label: "Q2", values: [61, 36] },
      ],
      unit: "£",
      highlight: "Q2",
      caption: "Quarterly revenue",
    });
    expect(figure.getAttribute("data-kind")).toBe("groupedBar");
    expect(figure.querySelectorAll(".uc-chart-legend [data-series]")).toHaveLength(2);
    expect(figure.querySelectorAll("path.uc-chart-bar[data-series]")).toHaveLength(4);
    expect(figure.querySelector("figcaption")?.textContent).toBe("Quarterly revenue");
  });

  it("dispatches stackedBar through MultiSeriesBarChart with 100% segments", () => {
    const { figure } = draw({
      kind: "stackedBar",
      series: ["Web", "Telegram", "Email"],
      points: [
        { label: "Q1", values: [50, 30, 20] },
        { label: "Q2", values: [40, 40, 20] },
      ],
      unit: "tickets",
    });
    expect(figure.getAttribute("data-kind")).toBe("stackedBar");
    expect(figure.getAttribute("data-layout")).toBe("stacked");
    expect(figure.querySelectorAll(".uc-stack-row")).toHaveLength(2);
    expect(figure.querySelectorAll(".uc-stack-seg")).toHaveLength(6);
  });

  it("dispatches sparkline through SparklineChart with tone and collapses when empty", () => {
    const filled = render(
      <Chart {...host()} kind="sparkline" points={[10, 14, 12, 18]} tone="success" unit="£" caption="7d trend" />,
    );
    const spark = filled.container.querySelector("figure.uc-sparkline");
    expect(spark).not.toBeNull();
    expect(spark?.getAttribute("data-layout")).toBe("sparkline");
    expect(spark?.getAttribute("data-tone")).toBe("success");
    expect(spark?.querySelector("path.uc-spark-line")).not.toBeNull();
    expect(spark?.querySelector("figcaption")?.textContent).toBe("7d trend");

    const empty = render(<Chart {...host()} kind="sparkline" points={[]} />);
    expect(empty.container.firstChild).toBeNull();
  });
});
