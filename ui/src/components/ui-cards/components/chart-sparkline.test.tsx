/**
 * Sparkline module tests (T-1204 / D-1204, Slice S5):
 * normal, flat, single-point, negative, dense-30, empty-null, tones, screen-reader summary,
 * ResizeObserver width measurement, per-instance gradient ids, and CSS partial hygiene.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, render, screen } from "@testing-library/react";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CHART_MAX_POINTS, readChart, TONES, type Tone } from "../host/canon";
import { SparklineChart } from "./chart-sparkline";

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

function triggerResize() {
  act(() => {
    for (const { callback, targets, observer } of [...observers]) {
      if (targets.size > 0) {
        callback([...targets].map((target) => ({ target }) as ResizeObserverEntry), observer);
      }
    }
  });
}

let boxWidth = 0;
const original = {
  observer: globalThis.ResizeObserver,
  clientWidth: Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth"),
};

beforeAll(() => {
  globalThis.ResizeObserver = ResizeObserverFake as unknown as typeof ResizeObserver;
  Object.defineProperty(Element.prototype, "clientWidth", {
    configurable: true,
    get(this: Element) {
      return this.classList.contains("uc-sparkline") ? boxWidth : 0;
    },
  });
});

afterAll(() => {
  globalThis.ResizeObserver = original.observer;
  if (original.clientWidth) {
    Object.defineProperty(Element.prototype, "clientWidth", original.clientWidth);
  }
});

beforeEach(() => {
  boxWidth = 0;
});

function drawSparkline(opts: { points: unknown; tone?: unknown; unit?: string; caption?: string; label?: string }) {
  const reading = readChart({ kind: "sparkline", points: opts.points, tone: opts.tone });
  return render(
    <SparklineChart
      reading={reading}
      unit={opts.unit}
      caption={opts.caption}
      accessibility={opts.label ? { label: opts.label } : undefined}
    />,
  );
}

describe("SparklineChart", () => {
  it("renders a 32 px SVG polyline, per-instance linear gradient fill, and 2.75 px end dot with 140 px fallback", () => {
    const { container } = drawSparkline({
      points: [9800, 10250, 10100, 10900, 11450, 11920, 12480],
      tone: "success",
      unit: "£",
    });
    const figure = container.querySelector("figure.uc-sparkline");
    expect(figure).not.toBeNull();
    expect(figure?.getAttribute("data-view")).toBe("Chart");
    expect(figure?.getAttribute("data-layout")).toBe("sparkline");
    expect(figure?.getAttribute("data-tone")).toBe("success");

    const svg = figure?.querySelector("svg");
    expect(svg?.getAttribute("height")).toBe("32");
    expect(svg?.getAttribute("viewBox")).toBe("0 0 140 32");
    expect(svg?.getAttribute("aria-hidden")).toBe("true");

    const line = svg?.querySelector("path.uc-spark-line");
    expect(line?.getAttribute("pathLength")).toBe("1");
    expect(line?.getAttribute("d")?.match(/[ML]/g)).toHaveLength(7);

    const grad = svg?.querySelector("linearGradient");
    const gradId = grad?.getAttribute("id");
    expect(gradId).toMatch(/^uc-spark-grad-/);
    expect(svg?.querySelector("path.uc-spark-area")?.getAttribute("fill")).toBe(`url(#${gradId})`);

    const dot = svg?.querySelector("circle.uc-spark-dot");
    expect(dot?.getAttribute("r")).toBe("2.75");
    expect(Number(dot?.getAttribute("cx"))).toBe(137);
    expect(Number(dot?.getAttribute("cy"))).toBe(4);
  });

  it("measures width via ResizeObserver and updates viewBox on resize", () => {
    boxWidth = 180;
    const { container } = drawSparkline({ points: [10, 20, 30] });
    const svg = container.querySelector("svg");
    expect(svg?.getAttribute("viewBox")).toBe("0 0 180 32");

    boxWidth = 240;
    triggerResize();
    expect(svg?.getAttribute("viewBox")).toBe("0 0 240 32");
    expect(Number(svg?.querySelector("circle.uc-spark-dot")?.getAttribute("cx"))).toBe(237);
  });

  it("draws a flat series as a horizontal midline at y = 16 with zero divide-by-zero NaN", () => {
    const { container } = drawSparkline({ points: [42, 42, 42, 42] });
    const lineD = container.querySelector("path.uc-spark-line")?.getAttribute("d") ?? "";
    expect(lineD).not.toContain("NaN");
    expect(lineD).not.toContain("Infinity");
    const ys = [...lineD.matchAll(/[ML][\d.]+ ([\d.]+)/g)].map((match) => Number(match[1]));
    expect(ys).toEqual([16, 16, 16, 16]);
    expect(Number(container.querySelector("circle.uc-spark-dot")?.getAttribute("cy"))).toBe(16);
  });

  it("draws a single point as a centred dot with no degenerate polyline or area path", () => {
    const { container } = drawSparkline({ points: [12.5], unit: "%" });
    expect(container.querySelector("path.uc-spark-line")).toBeNull();
    expect(container.querySelector("path.uc-spark-area")).toBeNull();
    const dot = container.querySelector("circle.uc-spark-dot");
    expect(Number(dot?.getAttribute("cx"))).toBe(70);
    expect(Number(dot?.getAttribute("cy"))).toBe(16);
    expect(container.querySelector(".uc-sr")?.textContent).toBe("12.5%");
  });

  it("handles negative values cleanly inside vertical plot bounds", () => {
    const { container } = drawSparkline({ points: [-12, -25, -4, -9], unit: "°C" });
    const lineD = container.querySelector("path.uc-spark-line")?.getAttribute("d") ?? "";
    expect(lineD).not.toContain("NaN");
    const ys = [...lineD.matchAll(/[ML][\d.]+ ([\d.]+)/g)].map((match) => Number(match[1]));
    expect(Math.min(...ys)).toBe(4);
    expect(Math.max(...ys)).toBe(28);
    expect(container.querySelector(".uc-sr")?.textContent).toContain("-12 °C → -9 °C");
    expect(container.querySelector(".uc-sr")?.textContent).toContain("-25 °C–-4 °C");
  });

  it("renders a full 30-point dense sparkline without dropping vertices", () => {
    expect(CHART_MAX_POINTS.sparkline).toBe(30);
    const dense = Array.from({ length: CHART_MAX_POINTS.sparkline }, (_, i) => 50 + Math.round(Math.sin(i / 3) * 20));
    const { container } = drawSparkline({ points: dense });
    const lineD = container.querySelector("path.uc-spark-line")?.getAttribute("d") ?? "";
    expect(lineD.match(/[ML]/g)).toHaveLength(30);
  });

  it("returns null when points are empty or invalid so repeated tile slots collapse cleanly", () => {
    expect(drawSparkline({ points: [] }).container.innerHTML).toBe("");
    expect(drawSparkline({ points: undefined }).container.innerHTML).toBe("");
    expect(drawSparkline({ points: [Number.NaN] }).container.innerHTML).toBe("");
  });

  it("supports all canon tones and falls back to brand when tone is omitted or invalid", () => {
    for (const tone of TONES as readonly Tone[]) {
      const { container, unmount } = drawSparkline({ points: [1, 2, 3], tone });
      expect(container.querySelector("figure.uc-sparkline")?.getAttribute("data-tone")).toBe(tone);
      unmount();
    }
    const { container } = drawSparkline({ points: [1, 2], tone: "not-a-tone" });
    expect(container.querySelector("figure.uc-sparkline")?.getAttribute("data-tone")).toBe("brand");
  });

  it("provides a language-neutral screen-reader summary for labelled and unlabelled points plus optional caption", () => {
    const { container, unmount } = drawSparkline({
      points: [
        { label: "Mon", value: 0.9 },
        { label: "Tue", value: 0.8 },
        { label: "Wed", value: 1.9 },
        { label: "Thu", value: 1.8 },
      ],
      unit: "%",
      caption: "7-day error trend",
      label: "Error rate trend",
    });
    expect(screen.getByRole("figure", { name: "Error rate trend" })).toBeTruthy();
    expect(container.querySelector(".uc-sr")?.textContent).toBe("Mon: 0.9% → Thu: 1.8% (0.8%–1.9%)");
    expect(container.querySelector("figcaption.uc-chart-caption")?.textContent).toBe("7-day error trend");
    unmount();
  });

  it("assigns distinct linearGradient ids to sibling sparklines", () => {
    const readingA = readChart({ kind: "sparkline", points: [1, 2, 3], tone: "success" });
    const readingB = readChart({ kind: "sparkline", points: [3, 2, 1], tone: "danger" });
    const { container } = render(
      <div>
        <SparklineChart reading={readingA} />
        <SparklineChart reading={readingB} />
      </div>,
    );
    const ids = [...container.querySelectorAll("linearGradient")].map((el) => el.getAttribute("id"));
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });
});

describe("sparkline-meter CSS partial contract", () => {
  const cssPath = path.resolve(__dirname, "../styles/partials/sparkline-meter.css");
  const raw = readFileSync(cssPath, "utf8");
  const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, "");

  it("uses only --uc-* tokens under .ui-card with zero raw hex, zero transition: all, zero will-change, and split motion", () => {
    expect(raw.trimStart().startsWith("/*")).toBe(true);
    expect(raw.slice(0, raw.indexOf("*/"))).toMatch(/Owns /);
    expect(stripped).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(stripped).not.toMatch(/transition:\s*all/);
    expect(stripped).not.toMatch(/will-change/);
    expect(stripped).not.toMatch(/animation:[^;]*infinite/);
    // Zero custom property definitions outside tokens.css
    expect(stripped.match(/--uc-[a-z0-9-]+\s*:/g) ?? []).toEqual([]);
    // Zero un-prefixed app custom property reads
    expect(stripped.match(/var\(--(?!uc-)[a-z0-9-]+/g) ?? []).toEqual([]);
    // Components section has no transition; motion section disables animations & transitions under reduced motion
    const splitMarker = "/* ── Section 2: fold into styles/motion.css";
    const splitAt = raw.indexOf(splitMarker);
    expect(splitAt).toBeGreaterThan(0);
    const componentsHalf = raw.slice(0, splitAt).replace(/\/\*[\s\S]*?\*\//g, "");
    const motionHalf = raw.slice(splitAt).replace(/\/\*[\s\S]*?\*\//g, "");
    expect(componentsHalf).not.toMatch(/transition/);
    expect(motionHalf).toContain("@media (prefers-reduced-motion: reduce)");
    expect(motionHalf).toContain("animation: none");
    expect(motionHalf).toContain("transition: none");
  });
});
