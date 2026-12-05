/**
 * Unit tests for Visual 5 channel projection helpers (`sparklineChartLines`, `meterLines`)
 * and the `metric-tiles` recipe (T-1204 / D-1204, Slice S5).
 */

import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CATALOGUE_ID,
  CATALOGUE_VERSION,
  countRenderedNodes,
  LIMITS,
  readChart,
  validateCardStructure,
  validateDataModel,
} from "../../canon/a2ui-chat-catalogue.mjs";
import commonTypes from "../../canon/a2ui/common_types.json" with { type: "json" };
import serverToClient from "../../canon/a2ui/server_to_client.json" with { type: "json" };
import { createCardBuilder } from "../build.js";
import { playerOneCatalogueSchema } from "../catalogue-schema.js";
import { checkFillData, fillRecipe, sampleKeysLine } from "../recipes/fill.js";
import { loadRecipeFile, resolveBundledRecipesDir } from "../recipes/index.js";
import { meterLines, sparklineChartLines } from "./project-sparkline-meter.js";

const builder = createCardBuilder({
  validate: validateCardStructure,
  validateDataModel,
  limits: LIMITS,
  catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
  schemas: { serverToClient, commonTypes, catalog: playerOneCatalogueSchema(serverToClient) },
});

describe("sparklineChartLines", () => {
  it("projects a monotonic trend as <first> → <last> without a redundant range", () => {
    const reading = readChart({
      kind: "sparkline",
      points: [9800, 10250, 10100, 10900, 11450, 11920, 12480],
      tone: "success",
    });
    expect(sparklineChartLines(reading, "£")).toEqual(["£9,800 → £12,480"]);
  });

  it("adds (<low>–<high>) when intermediate points exceed the start/end bounds", () => {
    const reading = readChart({
      kind: "sparkline",
      points: [0.9, 0.8, 0.9, 1.1, 1.3, 1.9, 1.8],
      tone: "danger",
    });
    expect(sparklineChartLines(reading, "%")).toEqual(["0.9% → 1.8% (0.8%–1.9%)"]);
  });

  it("handles flat series, single points (plain and labelled), negative values, and optional captions", () => {
    expect(sparklineChartLines(readChart({ kind: "sparkline", points: [5, 5, 5] }))).toEqual(["5 → 5"]);
    expect(sparklineChartLines(readChart({ kind: "sparkline", points: [42] }), "£")).toEqual(["£42"]);
    expect(sparklineChartLines(readChart({ kind: "sparkline", points: [{ label: "Mon", value: 42 }] }), "£")).toEqual([
      "Mon: £42",
    ]);
    expect(sparklineChartLines(readChart({ kind: "sparkline", points: [-10, -15, -4] }), "°C")).toEqual([
      "-10 °C → -4 °C (-15 °C–-4 °C)",
    ]);
    expect(sparklineChartLines(readChart({ kind: "sparkline", points: [1, 3, 2] }), "ms", "  7d  p95  ")).toEqual([
      "1 ms → 2 ms (1 ms–3 ms)",
      "7d p95",
    ]);
  });

  it("returns an empty array when the sparkline has no valid points", () => {
    expect(sparklineChartLines(readChart({ kind: "sparkline", points: [] }))).toEqual([]);
  });
});

describe("meterLines", () => {
  it("renders a 10-cell bar with percent, label, and targetLabel", () => {
    expect(
      meterLines(
        {
          id: "m1",
          component: "Meter",
          value: 8420,
          max: 10000,
          target: 8000,
          tone: "warning",
          label: "£8,420 / £10,000",
          targetLabel: "Plan £8k",
        },
        {},
      ),
    ).toEqual(["▰▰▰▰▰▰▰▰▱▱ 84% · £8,420 / £10,000 (Plan £8k)"]);
  });

  it("clamps filled cells to 10 when value exceeds max while preserving the true percentage", () => {
    expect(
      meterLines(
        {
          id: "m2",
          component: "Meter",
          value: 11.8,
          max: 10,
          tone: "danger",
          label: "11.8 / 10 GB",
          targetLabel: "118%",
        },
        {},
      ),
    ).toEqual(["▰▰▰▰▰▰▰▰▰▰ 118% · 11.8 / 10 GB (118%)"]);
  });

  it("handles zero, 100%, label-only, targetLabel-only, and bare numeric meters without inventing English words", () => {
    expect(meterLines({ id: "m0", component: "Meter", value: 0, max: 100 }, {})).toEqual(["▱▱▱▱▱▱▱▱▱▱ 0%"]);
    expect(meterLines({ id: "m100", component: "Meter", value: 100, max: 100 }, {})).toEqual(["▰▰▰▰▰▰▰▰▰▰ 100%"]);
    expect(meterLines({ id: "ml", component: "Meter", value: 50, max: 100, label: "50 / 100" }, {})).toEqual([
      "▰▰▰▰▰▱▱▱▱▱ 50% · 50 / 100",
    ]);
    expect(meterLines({ id: "mt", component: "Meter", value: 50, max: 100, targetLabel: "80%" }, {})).toEqual([
      "▰▰▰▰▰▱▱▱▱▱ 50% (80%)",
    ]);
  });

  it("resolves absolute and relative bound paths and returns [] when absent or invalid", () => {
    const boundComponent = {
      id: "stat-meter",
      component: "Meter",
      value: { path: "meter/value" },
      max: { path: "meter/max" },
      target: { path: "meter/target" },
      tone: { path: "meter/tone" },
      label: { path: "meter/label" },
      targetLabel: { path: "meter/targetLabel" },
    };
    const scope = {
      meter: { value: 9, max: 10, label: "9 / 10", targetLabel: "90%" },
    };
    expect(meterLines(boundComponent, {}, scope)).toEqual(["▰▰▰▰▰▰▰▰▰▱ 90% · 9 / 10 (90%)"]);
    // Tile without a meter collapses cleanly
    expect(meterLines(boundComponent, {}, { label: "Revenue" })).toEqual([]);

    const absComponent = {
      id: "abs-meter",
      component: "Meter",
      value: { path: "/quota/used" },
      max: { path: "/quota/limit" },
    };
    expect(meterLines(absComponent, { quota: { used: 3, limit: 10 } })).toEqual(["▰▰▰▱▱▱▱▱▱▱ 30%"]);
    expect(meterLines({ id: "bad", component: "Meter", value: -1, max: 10 }, {})).toEqual([]);
    expect(meterLines({ id: "zero-max", component: "Meter", value: 5, max: 0 }, {})).toEqual([]);
  });
});

describe("metric-tiles recipe", () => {
  const recipePath = path.join(resolveBundledRecipesDir(), "metric-tiles.json");

  it("loads cleanly via loadRecipeFile with Quill's exact wording and avoids the word usage", () => {
    const recipe = loadRecipeFile(recipePath);
    expect(recipe.name).toBe("metric-tiles");
    expect(recipe.hint).toBe("KPIs with sparklines, targets, quotas");
    expect(recipe.when).toBe(
      "Headline metrics that need a mini trend line (sparkline) or progress against a target or quota (meter): revenue, budgets, storage, SLAs. Plain figures with a change pill, figures; a full trend over time, line-chart.",
    );
    expect(recipe.vary).toBe(
      "Fill: data shaped like the sample (stats: label, value, change, changeLabel, sparkline, sparkTone, unit, meter, description); omit sparkline or meter on tiles that do not need them.",
    );
    expect(recipe.vary.startsWith(`Fill: data shaped like the sample (${sampleKeysLine(recipe.data)})`)).toBe(true);
    expect(JSON.stringify(recipe)).not.toMatch(/\busage\b/i);
  });

  it("passes validateCardStructure, rendered-node cap, checkFillData, fillRecipe, and builder.build", () => {
    const recipe = loadRecipeFile(recipePath);
    const checked = validateCardStructure({ components: recipe.components, data: recipe.data });
    expect(checked.ok ? [] : checked.errors).toEqual([]);
    if (!checked.ok) {
      return;
    }
    expect(countRenderedNodes(checked.card, recipe.data ?? {})).toBeLessThanOrEqual(LIMITS.maxRenderedNodes);
    expect(checkFillData(recipe, recipe.data)).toEqual([]);

    const filled = fillRecipe(recipe, { recipe: "metric-tiles", data: recipe.data });
    expect(filled.ok).toBe(true);
    if (!filled.ok) {
      return;
    }
    const built = builder.build(
      filled.show,
      { sessionKey: "agent:main:main" },
      { uiId: "ui_aaaaaaaaaaaaaaaaaaaa", at: "2026-12-04T22:00:00.000Z" },
    );
    expect(built.ok ? [] : built.errors).toEqual([]);
  });

  it("fills cleanly with custom agent data omitting sparkline or meter on individual tiles and supporting over-quota meters", () => {
    const recipe = loadRecipeFile(recipePath);
    const custom = {
      stats: [
        {
          label: "Uptime",
          value: "99.94%",
          change: { label: "+0.02%", tone: "success" },
          sparkline: [99.9, 99.91, 99.92, 99.94],
          sparkTone: "success",
          unit: "%",
        },
        {
          label: "Budget",
          value: "€12,400",
          change: { label: "124%", tone: "danger" },
          meter: { value: 12400, max: 10000, tone: "danger", label: "€12.4k / €10k", targetLabel: "124%" },
          description: "Q4 marketing cap crossed.",
        },
        {
          label: "Open incidents",
          value: "0",
          change: { label: "Clear", tone: "success" },
        },
      ],
    };
    const filled = fillRecipe(recipe, {
      recipe: "metric-tiles",
      title: "Weekly service health",
      data: custom,
    });
    expect(filled.ok).toBe(true);
    if (!filled.ok) {
      return;
    }
    const built = builder.build(
      filled.show,
      { sessionKey: "agent:main:main" },
      { uiId: "ui_bbbbbbbbbbbbbbbbbbbb", at: "2026-12-04T22:00:00.000Z" },
    );
    expect(built.ok ? [] : built.errors).toEqual([]);
  });
});
