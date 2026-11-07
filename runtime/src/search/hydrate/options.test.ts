/**
 * The hydrated call's own parameters, read at the boundary
 * (sections/01-the-call.md): `attach`, `budget` and `refresh`, each with the
 * values a model writes when it gets one wrong. A malformed value is named for
 * the ignored-parameter note and never fails the search; a malformed `attach`
 * reads as pointers alone, never as every group.
 */
import { describe, expect, it } from "vitest";
import { budgetForAim, DEFAULT_HYDRATE_BUDGET, pointersOnly, readHydrateOptions } from "./options.js";
import { ATTACHABLE_GROUPS, HYDRATE_BUDGET_DEFAULTS } from "./plan.js";

describe("attach", () => {
  it("lets every group in when absent", () => {
    const options = readHydrateOptions({});
    expect([...options.attach]).toEqual([...ATTACHABLE_GROUPS]);
    expect(options.malformed).toEqual([]);
    expect(pointersOnly(options)).toBe(false);
  });

  it("narrows to the groups named, and `[]` asks for pointers alone", () => {
    expect([...readHydrateOptions({ attach: ["tools", "skills"] }).attach]).toEqual(["tools", "skills"]);
    const none = readHydrateOptions({ attach: [] });
    expect(pointersOnly(none)).toBe(true);
    expect(none.malformed).toEqual([]);
  });

  it.each([
    ["a string", "tools"],
    ["null", null],
    ["a number", 3],
    ["an object", { tools: true }],
    ["an unknown group", ["tools", "chats"]],
    ["a non-string entry", ["tools", 1]],
    ["a nested array", [["tools"]]],
  ])("reads %s as pointers alone and names it, so no tool load is persisted", (_label, attach) => {
    const options = readHydrateOptions({ attach });
    expect(options.attach.size).toBe(0);
    expect(pointersOnly(options)).toBe(true);
    expect(options.malformed).toEqual(["attach"]);
  });
});

describe("budget", () => {
  it("is the default when absent", () => {
    expect(readHydrateOptions({}).budget).toEqual(DEFAULT_HYDRATE_BUDGET);
  });

  it("sets the aim, with the ceiling and tolerance in the default's proportions", () => {
    expect(readHydrateOptions({ budget: 20_000 }).budget).toEqual({
      aimBytes: 20_000,
      ceilingBytes: 24_000,
      toleranceBytes: 1_600,
    });
    // A tiny budget is tiny all the way down: no tolerance admits a 4 kB item.
    expect(budgetForAim(20)).toEqual({ aimBytes: 20, ceilingBytes: 24, toleranceBytes: 1 });
    expect(readHydrateOptions({ budget: 0 }).budget).toEqual({ aimBytes: 0, ceilingBytes: 0, toleranceBytes: 0 });
  });

  it("caps a huge budget at the most a caller may ask for, and drops a fraction", () => {
    expect(readHydrateOptions({ budget: 1e12 }).budget.aimBytes).toBe(HYDRATE_BUDGET_DEFAULTS.maxAimBytes);
    expect(readHydrateOptions({ budget: Number.MAX_SAFE_INTEGER }).budget.toleranceBytes).toBe(
      HYDRATE_BUDGET_DEFAULTS.toleranceBytes,
    );
    expect(readHydrateOptions({ budget: 1_234.9 }).budget.aimBytes).toBe(1_234);
  });

  it.each([
    ["negative", -1],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["a numeric string", "5000"],
    ["null", null],
    ["an array", [5000]],
  ])("reads %s as absent and names it", (_label, budget) => {
    const options = readHydrateOptions({ budget });
    expect(options.budget).toEqual(DEFAULT_HYDRATE_BUDGET);
    expect(options.malformed).toEqual(["budget"]);
  });
});

describe("refresh", () => {
  it("is empty when absent, and trims the names it is given, dropping blanks", () => {
    expect(readHydrateOptions({}).refresh.size).toBe(0);
    const options = readHydrateOptions({ refresh: [" schedule-router ", "", "  ", "/notes/a.md:1-40"] });
    expect([...options.refresh]).toEqual(["schedule-router", "/notes/a.md:1-40"]);
    expect(options.malformed).toEqual([]);
  });

  it.each([
    ["a string", "schedule-router"],
    ["null", null],
    ["an object", { name: "schedule-router" }],
    ["a non-string entry", ["schedule-router", 7]],
    ["a null entry", [null]],
  ])("reads %s as absent and names it", (_label, refresh) => {
    const options = readHydrateOptions({ refresh });
    expect(options.refresh.size).toBe(0);
    expect(options.malformed).toEqual(["refresh"]);
  });
});

it("names every malformed parameter at once, in order, and keeps the good ones", () => {
  const options = readHydrateOptions({ attach: "all", budget: -5, refresh: ["ok"] });
  expect(options.malformed).toEqual(["attach", "budget"]);
  expect([...options.refresh]).toEqual(["ok"]);
});
