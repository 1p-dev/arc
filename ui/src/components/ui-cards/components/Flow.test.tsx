/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, render } from "@testing-library/react";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import Flow, { type FlowProps } from "./Flow";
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

function reportResize() {
  act(() => {
    for (const { callback, targets, observer } of [...observers]) {
      if (targets.size > 0) {
        callback([...targets].map((target) => ({ target }) as ResizeObserverEntry), observer);
      }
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
      return this.classList.contains("uc-flow") ? room : 0;
    },
  });
});

afterAll(() => {
  globalThis.ResizeObserver = original.observer;
  if (original.clientWidth) Object.defineProperty(Element.prototype, "clientWidth", original.clientWidth);
});

beforeEach(() => {
  room = 680;
  observers.clear();
});

const LINEAR_NODES = [
  { id: "lint", label: "Lint & unit", sublabel: "Runner cmt · 2m", tone: "success", status: "done" },
  { id: "build", label: "Build images", sublabel: "Runtime + UI · 4m", tone: "success", status: "done" },
  { id: "stage", label: "Deploy staging", sublabel: "mai bare metal", tone: "info", status: "active" },
  { id: "prod", label: "Roll prod", sublabel: "Manual gate", tone: "neutral", status: "todo" },
];

const LINEAR_EDGES = [
  { from: "lint", to: "build", label: "Pass", tone: "success", style: "solid" },
  { from: "build", to: "stage", label: "Digest", tone: "neutral", style: "solid" },
  { from: "stage", to: "prod", label: "Smoke", tone: "neutral", style: "dashed" },
];

const BRANCHED_NODES = [
  { id: "submit", label: "Submit claim", sublabel: "Receipt & category", tone: "brand", status: "done", icon: "file-text" },
  { id: "auto", label: "Policy check", sublabel: "Automated rules", tone: "info", status: "done" },
  { id: "review", label: "Manager review", sublabel: "Budget owner", tone: "warning", status: "active" },
  { id: "payout", label: "Payout", sublabel: "Next payroll run", tone: "success", status: "todo" },
  { id: "revise", label: "Return to sender", sublabel: "Fix & resubmit", tone: "danger", status: "error" },
];

const BRANCHED_EDGES = [
  { from: "submit", to: "auto", label: "< £500", tone: "neutral", style: "solid" },
  { from: "submit", to: "review", label: "≥ £500", tone: "warning", style: "solid" },
  { from: "auto", to: "payout", label: "Pass", tone: "success", style: "solid" },
  { from: "review", to: "payout", label: "Approve", tone: "success", style: "solid" },
  { from: "review", to: "revise", label: "Reject", tone: "danger", style: "solid" },
  { from: "revise", to: "submit", label: "Resubmit", tone: "neutral", style: "dashed" },
];

function draw(props: Partial<FlowProps> & Pick<FlowProps, "nodes" | "edges">, extra?: { label?: string; description?: string }) {
  return render(<Flow {...host()} {...props} accessibility={extra} />);
}

describe("Flow", () => {
  it("returns null on empty or malformed nodes with no empty box", () => {
    const empty = draw({ nodes: [], edges: [] });
    expect(empty.container).toBeEmptyDOMElement();

    const bad = draw({ nodes: null, edges: null });
    expect(bad.container).toBeEmptyDOMElement();
  });

  it("renders a single node without a connector SVG", () => {
    const { container } = draw({
      nodes: [{ id: "only", label: "Intake", sublabel: "Webhook", icon: "file-text" }],
      edges: [],
    });
    const fig = container.querySelector("figure.uc-flow");
    expect(fig).toHaveAttribute("data-view", "Flow");
    expect(fig).toHaveAttribute("data-layout", "single");
    expect(container.querySelector("svg.uc-flow-svg")).toBeNull();
    expect(container.querySelectorAll(".uc-flow-node")).toHaveLength(1);
    expect(container.querySelector(".uc-flow-node-icon")).not.toBeNull();
    expect([...container.querySelectorAll("ol.uc-sr li")].map((li) => li.textContent)).toEqual(["Intake · Webhook"]);
  });

  it("draws a linear pipeline left-to-right on desktop with status glyphs, dashed edge, caption and sr list", () => {
    const { container } = draw(
      { nodes: LINEAR_NODES, edges: LINEAR_EDGES, direction: "lr", caption: "Measured at 21:40 UTC." },
      { label: "Release pipeline", description: "Four release stages" },
    );
    const fig = container.querySelector("figure.uc-flow") as HTMLElement;
    expect(fig).toHaveAttribute("data-layout", "lr");
    expect(fig).toHaveAttribute("aria-label", "Release pipeline");
    expect(fig).toHaveAttribute("title", "Four release stages");
    expect(container.querySelectorAll(".uc-flow-node")).toHaveLength(4);
    expect(container.querySelectorAll("svg.uc-flow-svg g.uc-flow-edge")).toHaveLength(3);
    expect(container.querySelector("svg.uc-flow-svg")).toHaveAttribute("aria-hidden", "true");
    const pills = [...container.querySelectorAll(".uc-flow-pill")].map((el) => el.textContent);
    expect(pills).toEqual(["Pass", "Digest", "Smoke"]);
    const dashedPaths = container.querySelectorAll('path.uc-flow-path[stroke-dasharray="4 4"]');
    expect(dashedPaths).toHaveLength(1);
    expect(container.querySelector("figcaption.uc-flow-caption")?.textContent).toBe("Measured at 21:40 UTC.");
    const sr = [...container.querySelectorAll("ol.uc-sr li")].map((li) => li.textContent);
    expect(sr).toEqual([
      "✓ Lint & unit · Runner cmt · 2m (→ Pass: Build images)",
      "✓ Build images · Runtime + UI · 4m (→ Digest: Deploy staging)",
      "▸ Deploy staging · mai bare metal (→ Smoke: Roll prod)",
      "○ Roll prod · Manual gate",
    ]);
  });

  it("renders a branched flow with fork, merge, and cycle back-edge in lr and switches to tb on narrow resize", () => {
    const { container } = draw({ nodes: BRANCHED_NODES, edges: BRANCHED_EDGES, direction: "lr" });
    const fig = container.querySelector("figure.uc-flow") as HTMLElement;
    expect(fig).toHaveAttribute("data-layout", "lr");
    expect(container.querySelectorAll(".uc-flow-node")).toHaveLength(5);
    expect(container.querySelectorAll("g.uc-flow-edge[data-back]")).toHaveLength(1);
    expect(container.querySelector(".uc-flow-returns")).toBeNull();
    const backPill = [...container.querySelectorAll(".uc-flow-pill")].find((el) => el.textContent?.includes("Resubmit"));
    expect(backPill?.textContent).toBe("↩ Resubmit");

    // Resize to narrow chat pane (360px) -> switches cleanly to top-down with return summary strip
    room = 360;
    reportResize();
    expect(fig).toHaveAttribute("data-layout", "tb");
    expect(container.querySelectorAll(".uc-flow-return-note")).toHaveLength(1);
    expect(container.querySelector(".uc-flow-return-note")?.textContent).toContain("Resubmit");
    expect(container.querySelector(".uc-flow-return-note")?.textContent).toContain("Return to sender → Submit claim");
  });

  it("uses the indented branch rail on narrow widths when a layer has 3 or more parallel branches", () => {
    room = 360;
    const nodes = [
      { id: "start", label: "Trigger" },
      { id: "a", label: "Email" },
      { id: "b", label: "Slack" },
      { id: "c", label: "Webhook" },
      { id: "end", label: "Log" },
    ];
    const edges = [
      { from: "start", to: "a", label: "P1" },
      { from: "start", to: "b", label: "P2" },
      { from: "start", to: "c", label: "P3" },
      { from: "a", to: "end" },
      { from: "b", to: "end" },
      { from: "c", to: "end" },
    ];
    const { container } = draw({ nodes, edges, direction: "lr" });
    const fig = container.querySelector("figure.uc-flow") as HTMLElement;
    expect(fig).toHaveAttribute("data-layout", "tb-rail");
    for (const el of container.querySelectorAll<HTMLElement>(".uc-flow-node")) {
      const left = Number.parseFloat(el.style.left);
      const width = Number.parseFloat(el.style.width);
      expect(left).toBeGreaterThanOrEqual(0);
      expect(left + width).toBeLessThanOrEqual(360);
    }
  });

  it("handles the full 16-node / 28-edge dense cap by auto-flipping to tb within width bounds", () => {
    const nodes = Array.from({ length: 16 }, (_, i) => ({
      id: `n${i}`,
      label: `Stage ${i + 1}`,
      sublabel: i % 2 === 0 ? `Owner ${i + 1}` : undefined,
      status: i < 4 ? "done" : i === 4 ? "active" : i === 15 ? "skipped" : "todo",
    }));
    const edges: Array<{ from: string; to: string; label?: string }> = [];
    for (let i = 0; i < 15; i += 1) {
      edges.push({ from: `n${i}`, to: `n${i + 1}`, label: i % 3 === 0 ? `E${i}` : undefined });
    }
    for (let i = 0; i < 13; i += 1) {
      edges.push({ from: `n${i}`, to: `n${i + 2}` });
    }
    expect(edges).toHaveLength(28);

    const { container } = draw({ nodes, edges, direction: "lr" });
    const fig = container.querySelector("figure.uc-flow") as HTMLElement;
    // 16 sequential ranks cannot fit at >=116px each inside 680px, so it auto-flips to tb.
    expect(fig).toHaveAttribute("data-layout", "tb");
    expect(container.querySelectorAll(".uc-flow-node")).toHaveLength(16);
    expect(container.querySelectorAll("g.uc-flow-edge")).toHaveLength(28);
    expect(container.querySelectorAll("ol.uc-sr li")).toHaveLength(16);
    for (const el of container.querySelectorAll<HTMLElement>(".uc-flow-node")) {
      const left = Number.parseFloat(el.style.left);
      const width = Number.parseFloat(el.style.width);
      expect(left).toBeGreaterThanOrEqual(0);
      expect(left + width).toBeLessThanOrEqual(680);
    }
  });

  it("never draws a reserved icon and obeys styles/cards.test.ts rules in partials/flow.css", () => {
    const { container } = draw({
      nodes: [{ id: "sec", label: "Check", icon: "lock" }],
      edges: [],
    });
    expect(container.querySelector(".uc-flow-node-icon")).toBeNull();

    const cssPath = path.resolve(__dirname, "../styles/partials/flow.css");
    const css = readFileSync(cssPath, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/var\(--(?!uc-)[a-z0-9-]+/);
    expect(css).not.toMatch(/transition:\s*all/);
    expect(css).not.toMatch(/will-change/);
    expect(css).not.toMatch(/corner-shape:/);
    expect(css).not.toMatch(/animation:[^;]*infinite/);
    expect(css).not.toMatch(/--uc-[a-z0-9-]+\s*:/);

    const flowSource =
      readFileSync(path.resolve(__dirname, "./Flow.tsx"), "utf8") +
      "\n" +
      readFileSync(path.resolve(__dirname, "./flow-lazy.tsx"), "utf8");
    const partialClasses = [...new Set([...css.matchAll(/\.(uc-flow[a-z0-9-]*)/g)].map((m) => m[1]))];
    expect(partialClasses.length).toBeGreaterThan(10);
    const dead = partialClasses.filter((cls) => !new RegExp(`["'\` ]${cls}["'\` ]`).test(flowSource));
    expect(dead).toEqual([]);
  });
});
