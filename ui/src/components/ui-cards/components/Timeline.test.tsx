/** @vitest-environment jsdom */
/**
 * Timeline (T-1204 / D-1204): ISO dates, datetimes, numeric offsets, progress fills, row and schedule
 * milestones, Today reference line (inside and outside horizon), groups, dense 24-row / 8-milestone
 * state, empty/null collapse, screen-reader summary, and CSS partial hygiene against cards.test.ts rules.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import Timeline, { type TimelineProps } from "./Timeline";
import { host } from "./test-host";

const SAMPLE_ROWS = [
  {
    group: "Discovery & design",
    label: "Wireframes & interviews",
    sublabel: "Design team",
    start: "2026-05-04",
    end: "2026-05-09",
    progress: 1,
    tone: "success",
  },
  {
    group: "Discovery & design",
    label: "Design sign-off",
    sublabel: "Product lead",
    start: "2026-05-10",
    tone: "brand",
    milestone: true,
  },
  {
    group: "Build & launch",
    label: "Frontend build",
    sublabel: "Frontend",
    start: "2026-05-11",
    end: "2026-05-17",
    progress: 0.45,
    tone: "info",
  },
  {
    group: "Build & launch",
    label: "QA audit",
    sublabel: "QA team",
    start: "2026-05-19",
    end: "2026-05-21",
    tone: "neutral",
  },
  {
    group: "Build & launch",
    label: "Public launch",
    start: "2026-05-22",
    tone: "success",
    milestone: true,
  },
];

const SAMPLE_MILESTONES = [
  { label: "Design lock", at: "2026-05-10", tone: "brand" },
  { label: "Go live", at: "2026-05-22", tone: "success" },
];

function draw(props: Partial<TimelineProps> & Pick<TimelineProps, "rows">) {
  const out = render(<Timeline {...host()} {...props} />);
  const figure = out.container.querySelector("figure.uc-timeline");
  return { ...out, figure };
}

describe("Timeline: empty and invalid inputs", () => {
  it("returns null with zero blank box when rows is empty or malformed", () => {
    expect(draw({ rows: [] }).container.innerHTML).toBe("");
    expect(draw({ rows: null }).container.innerHTML).toBe("");
    expect(draw({ rows: [{ label: "Bad", start: "not-a-date", end: "2026-05-05" }] }).container.innerHTML).toBe("");
  });
});

describe("Timeline: ISO calendar dates, groups, bars, milestones, and Today", () => {
  it("renders groups, bars with progress fills, row diamonds, schedule milestones, Today line, caption, and .uc-sr", () => {
    const { figure } = draw({
      rows: SAMPLE_ROWS,
      milestones: SAMPLE_MILESTONES,
      today: "2026-05-11",
      todayLabel: "Today",
      caption: "Dates in UTC",
      accessibility: { label: "Website roadmap", description: "May release schedule" },
    });
    expect(figure).not.toBeNull();
    expect(figure?.getAttribute("data-view")).toBe("Timeline");
    expect(figure?.getAttribute("aria-label")).toBe("Website roadmap");
    expect(figure?.getAttribute("title")).toBe("May release schedule");
    expect(figure?.hasAttribute("data-compact")).toBe(false);

    // Consecutive matching groups collapse into two quiet overline bands.
    const groups = [...(figure?.querySelectorAll(".uc-timeline-group-label") ?? [])].map((el) => el.textContent);
    expect(groups).toEqual(["Discovery & design", "Build & launch"]);

    // 3 duration bars + 2 row milestones = 5 rows.
    expect(figure?.querySelectorAll(".uc-timeline-row")).toHaveLength(5);
    expect(figure?.querySelectorAll(".uc-timeline-bar")).toHaveLength(3);
    expect(figure?.querySelectorAll(".uc-timeline-diamond")).toHaveLength(2);

    // Progress inner fills rendered for the two rows with progress (100% and 45%).
    const fills = [...(figure?.querySelectorAll(".uc-timeline-bar-fill") ?? [])].map(
      (el) => (el as HTMLElement).style.width,
    );
    expect(fills).toEqual(["100%", "45%"]);

    // Right-edge bar (QA audit 19–21 May ending near right edge) auto-flips its label to the left.
    const rows = [...(figure?.querySelectorAll(".uc-timeline-row") ?? [])];
    const qaTag = rows[3]?.querySelector(".uc-timeline-bar-tag");
    expect(qaTag?.getAttribute("data-side")).toBe("left");
    expect(qaTag?.textContent).toBe("19–21 May");

    // End milestone diamond flips its label left as well.
    const launchTag = rows[4]?.querySelector(".uc-timeline-bar-tag");
    expect(launchTag?.getAttribute("data-side")).toBe("left");
    expect(launchTag?.textContent).toBe("22 May");

    // Today pill and vertical line inside horizon.
    const todayPill = figure?.querySelector(".uc-timeline-today-pill");
    expect(todayPill?.textContent).toBe("Today · 11 May");
    expect(todayPill?.hasAttribute("data-outside")).toBe(false);
    expect(figure?.querySelectorAll(".uc-timeline-overlay .uc-timeline-today-line")).toHaveLength(1);

    // Schedule-wide milestones in axis header and dashed vertical lines in overlay.
    const gates = [...(figure?.querySelectorAll(".uc-timeline-gate-tag") ?? [])].map((el) => el.textContent);
    expect(gates).toEqual(["Design lock", "Go live"]);
    expect(figure?.querySelectorAll(".uc-timeline-overlay .uc-timeline-gate-line")).toHaveLength(2);

    // Caption & .uc-sr accessible summary.
    expect(figure?.querySelector("figcaption.uc-timeline-caption")?.textContent).toBe("Dates in UTC");
    const srItems = [...(figure?.querySelectorAll(".uc-sr li") ?? [])].map((el) => el.textContent);
    expect(srItems[0]).toBe("Today: 11 May");
    expect(srItems).toContain("◆ Design lock: 10 May");
    expect(srItems).toContain("Discovery & design — Wireframes & interviews (Design team): 4–9 May, 100%");
    expect(srItems).toContain("◆ Discovery & design — Design sign-off (Product lead): 10 May");
  });

  it("keeps Today language-neutral when todayLabel is omitted and shows edge arrows when far outside horizon", () => {
    const inside = draw({
      rows: [{ label: "Alpha", start: "2026-05-04", end: "2026-05-12" }],
      today: "2026-05-08",
    }).figure;
    const pill = inside?.querySelector(".uc-timeline-today-pill");
    expect(pill?.textContent).toBe("8 May");
    expect(pill?.textContent).not.toMatch(/today/i);

    const before = draw({
      rows: [{ label: "Alpha", start: "2026-06-10", end: "2026-06-20" }],
      today: "2026-01-01",
      todayLabel: "Now",
    }).figure;
    expect(before?.querySelector(".uc-timeline-today-pill")?.textContent).toBe("← Now · 1 Jan");
    expect(before?.querySelector(".uc-timeline-today-pill")?.getAttribute("data-outside")).toBe("before");
    expect(before?.querySelectorAll(".uc-timeline-overlay .uc-timeline-today-line")).toHaveLength(0);

    const after = draw({
      rows: [{ label: "Alpha", start: "2026-06-10", end: "2026-06-20" }],
      today: "2026-12-01",
      todayLabel: "Now",
    }).figure;
    expect(after?.querySelector(".uc-timeline-today-pill")?.textContent).toBe("Now · 1 Dec →");
    expect(after?.querySelector(".uc-timeline-today-pill")?.getAttribute("data-outside")).toBe("after");
    expect(after?.querySelectorAll(".uc-timeline-overlay .uc-timeline-today-line")).toHaveLength(0);
  });

  it("handles full-span bars by placing the label inside and clamps 1-day bars cleanly", () => {
    const { figure } = draw({
      rows: [
        { label: "Whole span", start: "2026-05-01", end: "2026-05-30", progress: 0.5 },
        { label: "Single day", start: "2026-05-15", end: "2026-05-15" },
        { label: "Final day", start: "2026-05-30", end: "2026-05-30" },
      ],
    });
    expect(figure?.querySelector(".uc-timeline-bar-inner")?.textContent).toBe("50%");
    const bars = [...(figure?.querySelectorAll(".uc-timeline-bar") ?? [])] as HTMLElement[];
    expect(bars[1]?.style.left).toMatch(/^46\./);
    expect(bars[1]?.style.width).toMatch(/^3\./);
    // Final 1-day bar anchors flush to the right edge so min-width: 8px never overflows.
    expect(bars[2]?.style.right).toBe("0px");
  });

  it("staggers colliding schedule milestones into two tiers without overlapping", () => {
    const { figure } = draw({
      rows: [{ label: "Build", start: "2026-05-01", end: "2026-05-30" }],
      milestones: [
        { label: "Gate Alpha", at: "2026-05-10" },
        { label: "Gate Beta", at: "2026-05-11" },
      ],
    });
    expect(figure?.querySelector(".uc-timeline-axis")?.getAttribute("data-tiers")).toBe("2");
    const tiers = [...(figure?.querySelectorAll(".uc-timeline-gate-tag") ?? [])].map((el) =>
      el.getAttribute("data-tier"),
    );
    expect(tiers).toEqual([null, "1"]);
  });
});

describe("Timeline: ISO datetime and numeric/relative modes", () => {
  it("renders UTC hourly ticks and same-day time spans without local-timezone shifts", () => {
    const { figure } = draw({
      rows: [
        { label: "Warmup", start: "2026-12-04T08:00", end: "2026-12-04T10:30", progress: 1 },
        { label: "Deploy", start: "2026-12-04T11:00", end: "2026-12-04T14:00" },
      ],
      today: "2026-12-04T10:00",
    });
    const ticks = [...(figure?.querySelectorAll(".uc-timeline-tick") ?? [])].map((el) => el.textContent);
    expect(ticks.length).toBeGreaterThanOrEqual(3);
    expect(ticks[0]).toBe("08:00");
    expect(ticks.at(-1)).toBe("14:00");

    const sr = [...(figure?.querySelectorAll(".uc-sr li") ?? [])].map((el) => el.textContent);
    expect(sr).toContain("Deploy: 4 Dec 11:00–14:00");
  });

  it("renders relative numeric schedules with unit on ticks, bars, and Today", () => {
    const { figure } = draw({
      rows: [
        { label: "Onboarding", start: 1, end: 3, progress: 0.75, tone: "info" },
        { label: "First review", start: 4, milestone: true },
        { label: "Ownership", start: 4, end: 6, tone: "success" },
      ],
      milestones: [{ label: "Probation", at: 6, tone: "brand" }],
      today: "2.5",
      todayLabel: "Now",
      unit: "Week",
    });
    const ticks = [...(figure?.querySelectorAll(".uc-timeline-tick") ?? [])].map((el) => el.textContent);
    expect(ticks[0]).toBe("Week 1");
    expect(ticks.at(-1)).toBe("Week 6");
    expect(figure?.querySelector(".uc-timeline-today-pill")?.textContent).toBe("Now · Week 2.5");
    expect(figure?.querySelector(".uc-sr")?.textContent).toContain("Onboarding: Week 1–3, 75%");
  });
});

describe("Timeline: dense 24-row / 8-milestone cap", () => {
  it("applies compact density above 12 rows and renders all 24 rows and 8 milestones", () => {
    const rows = Array.from({ length: 24 }, (_, i) => ({
      group: i < 12 ? "Phase 1" : "Phase 2",
      label: `Task ${i + 1}`,
      start: i + 1,
      end: i + 3,
      progress: i % 2 === 0 ? 0.5 : undefined,
    }));
    const milestones = Array.from({ length: 8 }, (_, i) => ({
      label: `M${i + 1}`,
      at: (i + 1) * 3,
    }));
    const { figure } = draw({ rows, milestones, unit: "Day" });
    expect(figure?.hasAttribute("data-compact")).toBe(true);
    expect(figure?.querySelectorAll(".uc-timeline-row")).toHaveLength(24);
    expect(figure?.querySelectorAll(".uc-timeline-gate-tag")).toHaveLength(8);
  });
});

describe("Timeline CSS partial hygiene (styles/cards.test.ts readiness)", () => {
  const cssPath = path.resolve(__dirname, "../styles/partials/timeline.css");
  const rawCss = readFileSync(cssPath, "utf8");
  const stripped = rawCss.replace(/\/\*[\s\S]*?\*\//g, "");
  const source =
    readFileSync(path.resolve(__dirname, "Timeline.tsx"), "utf8") +
    "\n" +
    readFileSync(path.resolve(__dirname, "timeline-lazy.tsx"), "utf8");

  it("uses only --uc-* tokens under .ui-card with zero raw hex, zero custom-property defs, zero transition: all, zero will-change", () => {
    expect(stripped).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(stripped).not.toMatch(/transition:\s*all/);
    expect(stripped).not.toMatch(/will-change/);
    expect(stripped).not.toMatch(/corner-shape:/);
    expect(stripped).not.toMatch(/@import\b/);
    // No custom property definitions outside tokens.css.
    expect(stripped.match(/--[a-z0-9-]+\s*:/g) ?? []).toEqual([]);
    // Only --uc-* custom property reads.
    expect(stripped.match(/var\(--(?!uc-)[a-z0-9-]+/g) ?? []).toEqual([]);
    // Only @container uic (max-width: 440px).
    const containers = [...stripped.matchAll(/@container\s+[^{]+/g)].map((m) => m[0].trim());
    expect(containers).toEqual(["@container uic (max-width: 440px)"]);
    // Reduced motion turns off bar animation.
    expect(stripped).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  });

  it("styles only .uc-timeline* classes that exist literally in Timeline.tsx or timeline-lazy.tsx", () => {
    const classes = [...new Set([...stripped.matchAll(/\.(uc-[a-z0-9-]+)/g)].map((m) => m[1]))];
    expect(classes.length).toBeGreaterThan(15);
    const dead = classes.filter((name) => !new RegExp(`["'\` ]${name}["'\` ]`).test(source));
    expect(dead).toEqual([]);
  });
});
