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
    for (const selector of ['[data-entrance="move"] .uc-chart-grow[data-axis="y"]', '[data-entrance="move"] .uc-chart-grow[data-axis="x"]', '[data-entrance="move"] .uc-chart-line', '[data-entrance="move"] .uc-chart-late']) {
      const body = rule(selector);
      expect(body).toMatch(/animation: uc-chart-/);
      expect(seconds(body)).toBeLessThanOrEqual(0.3);
    }
    const reduced = motion.slice(motion.lastIndexOf("@media (prefers-reduced-motion: reduce)"));
    expect(reduced).toMatch(/\.uc-chart-grow, \.uc-chart-line, \.uc-chart-late\) \{\s*animation: none;/);
    expect(motion).not.toMatch(/uc-chart[^{]*\{[^}]*infinite/);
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
});
