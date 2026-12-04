import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  LIMITS,
  countRenderedNodes,
  validateCardStructure,
} from "../../canon/a2ui-chat-catalogue.mjs";
import { fillRecipe } from "../recipes/fill.js";
import {
  RECIPE_HINT_MAX_CHARS,
  RECIPE_LINE_MAX_CHARS,
  loadRecipeFile,
  resolveBundledRecipesDir,
} from "../recipes/index.js";
import type { A2UIComponent } from "../types.js";
import { timelineLines } from "./project-timeline.js";

describe("timelineLines (Telegram projection)", () => {
  it("returns [] when rows is empty or invalid", () => {
    const component: A2UIComponent = { id: "t", component: "Timeline", rows: { path: "/rows" } };
    expect(timelineLines(component, { rows: [] })).toEqual([]);
    expect(timelineLines(component, {})).toEqual([]);
    expect(timelineLines(component, { rows: [{ label: "Bad", start: "yesterday", end: "2026-05-05" }] })).toEqual([]);
  });

  it("projects ISO dates, groups, progress, row milestones, schedule milestones, todayLabel, and caption", () => {
    const component: A2UIComponent = {
      id: "t",
      component: "Timeline",
      rows: { path: "/rows" },
      milestones: { path: "/milestones" },
      today: { path: "/today" },
      todayLabel: { path: "/todayLabel" },
      caption: { path: "/caption" },
    };
    const data = {
      today: "2026-05-11",
      todayLabel: "Today",
      milestones: [
        { label: "Design lock", at: "2026-05-10" },
        { label: "Public launch", at: "2026-05-22", tone: "success" },
      ],
      rows: [
        {
          group: "Discovery",
          label: "Wireframes",
          sublabel: "Design",
          start: "2026-05-04",
          end: "2026-05-09",
          progress: 1,
        },
        {
          group: "Discovery",
          label: "Sign-off",
          sublabel: "Product",
          start: "2026-05-10",
          milestone: true,
        },
        {
          group: "Build",
          label: "Frontend",
          start: "2026-05-11",
          end: "2026-05-17",
          progress: 0.45,
        },
        {
          group: "Build",
          label: "One-day cutover",
          start: "2026-05-22",
          end: "2026-05-22",
        },
      ],
      caption: "Dates in UTC",
    };

    expect(timelineLines(component, data)).toEqual([
      "Today: 11 May",
      "◆ Design lock (10 May) · ◆ Public launch (22 May)",
      "",
      "**Discovery**",
      "**Wireframes** · 4 May–9 May · 100% · Design",
      "◆ **Sign-off** · 10 May · Product",
      "",
      "**Build**",
      "**Frontend** · 11 May–17 May · 45%",
      "**One-day cutover** · 22 May",
      "Dates in UTC",
    ]);
  });

  it("stays strictly language-neutral when todayLabel is omitted (no invented English words)", () => {
    const component: A2UIComponent = {
      id: "t",
      component: "Timeline",
      rows: [{ label: "Planung", start: "2026-05-04", end: "2026-05-08" }],
      milestones: [{ label: "Start", at: "2026-05-08" }],
      today: "2026-05-06",
    };
    const lines = timelineLines(component, {});
    expect(lines).toEqual([
      "│ 6 May",
      "◆ Start (8 May)",
      "**Planung** · 4 May–8 May",
    ]);
    expect(lines.join("\n")).not.toMatch(/Today|Milestones/i);
  });

  it("projects ISO datetimes in UTC and relative numeric schedules with or without unit", () => {
    const dt: A2UIComponent = {
      id: "t",
      component: "Timeline",
      rows: [
        { label: "Backup", start: "2026-12-04T09:00", end: "2026-12-04T11:30", progress: 0.5 },
        { label: "Cutover", start: "2026-12-04T22:00", end: "2026-12-05T02:00" },
      ],
      today: "2026-12-04T10:15",
    };
    expect(timelineLines(dt, {})).toEqual([
      "│ 4 Dec 10:15",
      "**Backup** · 4 Dec 09:00–11:30 · 50%",
      "**Cutover** · 4 Dec 22:00–5 Dec 02:00",
    ]);

    const rel: A2UIComponent = {
      id: "t",
      component: "Timeline",
      rows: [
        { label: "Onboarding", start: 1, end: 3, progress: 0.75 },
        { label: "Check-in", start: 4, milestone: true },
      ],
      milestones: [{ label: "Review", at: 6 }],
      today: "2.5",
      unit: "Week",
    };
    expect(timelineLines(rel, {})).toEqual([
      "│ Week 2.5",
      "◆ Review (Week 6)",
      "**Onboarding** · Week 1–3 · 75%",
      "◆ **Check-in** · Week 4",
    ]);
  });

  it("caps long timelines at 20 rows with trailing ellipsis and reads relative scope paths", () => {
    const rows = Array.from({ length: 24 }, (_, i) => ({
      label: `Task ${i + 1}`,
      start: i + 1,
      end: i + 2,
    }));
    const component: A2UIComponent = {
      id: "t",
      component: "Timeline",
      rows: { path: "items" },
      unit: { path: "unit" },
      caption: { path: "note" },
    };
    const lines = timelineLines(component, {}, { items: rows, unit: "Day", note: "All tasks" });
    expect(lines).toHaveLength(22);
    expect(lines[0]).toBe("**Task 1** · Day 1–2");
    expect(lines[19]).toBe("**Task 20** · Day 20–21");
    expect(lines[20]).toBe("…");
    expect(lines[21]).toBe("All tasks");
  });
});

describe("timeline-bars recipe", () => {
  const recipePath = path.join(resolveBundledRecipesDir(), "timeline-bars.json");

  it("loads cleanly with Quill's exact wording, generic public sample data, and passes canon validation", () => {
    const recipe = loadRecipeFile(recipePath);
    expect(recipe.name).toBe("timeline-bars");
    expect(recipe.hint).toBe("schedule bars, milestones: roadmaps, Gantt");
    expect(recipe.hint.length).toBeLessThanOrEqual(RECIPE_HINT_MAX_CHARS);
    expect(recipe.hint).toMatch(/^[a-z][^\r\n]*[a-z]$/);
    expect(recipe.when).toBe(
      "A schedule, roadmap, Gantt or release plan of horizontal time bars across rows, with milestones and an optional today line. Discrete daily slots to view or pick, time-slots; a sequential checklist without dates, progress.",
    );
    expect(recipe.vary).toBe(
      "Fill: data shaped like the sample (rows: label, sublabel, group, start, end, progress, tone, milestone; milestones: label, at, tone; today, todayLabel, caption); use ISO dates YYYY-MM-DD, or adapt components with unit for numeric offsets; omit unused optional fields.",
    );
    expect(recipe.when.length).toBeLessThanOrEqual(RECIPE_LINE_MAX_CHARS);
    expect(recipe.vary.length).toBeLessThanOrEqual(RECIPE_LINE_MAX_CHARS);

    // Design Gate lock: generic public sample data only, zero internal Arc runner/host/agent names.
    const serialized = JSON.stringify(recipe);
    expect(serialized).not.toMatch(/\b(cmt|afl|mai|Hawk|Frank|agy-pc|v4\.0\.50|T-1204)\b/i);

    const checked = validateCardStructure({
      components: recipe.components,
      data: recipe.data,
    });
    expect(checked.ok ? [] : checked.errors).toEqual([]);
    if (checked.ok) {
      expect(countRenderedNodes(checked.card, recipe.data ?? {})).toBeLessThanOrEqual(LIMITS.maxRenderedNodes);
    }

    // Telegram projection renders the recipe's Timeline component cleanly.
    const timelineComponent = recipe.components.find((c) => c.component === "Timeline") as A2UIComponent;
    const projected = timelineLines(timelineComponent, recipe.data ?? {});
    expect(projected[0]).toBe("Today: 11 May");
    expect(projected[1]).toBe("◆ Design lock (10 May) · ◆ Public launch (22 May)");
    expect(projected).toContain("**Discovery & design**");
    expect(projected).toContain("**Build & launch**");
  });

  it("fills cleanly with both full sample data and minimal subsets omitting optional fields", () => {
    const recipe = loadRecipeFile(recipePath);

    const full = fillRecipe(recipe, { data: recipe.data ?? {} });
    expect(full.ok ? [] : full.errors).toEqual([]);

    const minimal = fillRecipe(recipe, {
      title: "Q3 release",
      data: {
        rows: [
          { label: "Alpha", start: "2026-07-01", end: "2026-07-10" },
          { label: "Beta cut", start: "2026-07-15", milestone: true },
        ],
      },
    });
    expect(minimal.ok ? [] : minimal.errors).toEqual([]);
    if (minimal.ok) {
      const checked = validateCardStructure({
        components: minimal.show.components,
        data: minimal.show.data,
      });
      expect(checked.ok ? [] : checked.errors).toEqual([]);
    }
  });
});
