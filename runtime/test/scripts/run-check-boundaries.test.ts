import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { boundarySteps, checkChainSteps, OWNED_BY_ANOTHER_LANE } from "../../scripts/run-check-boundaries.mjs";

/**
 * The derivation behind the `runtime-boundaries` battery lane.
 *
 * The lane's whole point is that it cannot drift from `pnpm check`: it reads
 * the chain out of package.json instead of holding a copy. So the two things
 * worth pinning are that it reads the chain correctly, and that a chain it
 * cannot read stops the lane instead of quietly running a shorter list.
 */

const RUNTIME_ROOT = path.resolve(import.meta.dirname, "../..");
const packageJsonText = (): string => fs.readFileSync(path.join(RUNTIME_ROOT, "package.json"), "utf8");

const withCheck = (chain: string): string => JSON.stringify({ scripts: { check: chain } });

describe("run-check-boundaries derives the lane's list from `pnpm check`", () => {
  it("reads the steps of a chain in order", () => {
    expect(checkChainSteps(withCheck("pnpm a && pnpm b:c && pnpm d:e-f"))).toEqual(["a", "b:c", "d:e-f"]);
  });

  it("drops exactly the steps another lane owns, and keeps their order otherwise", () => {
    expect(
      boundarySteps(withCheck("pnpm format:check && pnpm typecheck && pnpm lint && pnpm lint:wire:header-names")),
    ).toEqual(["format:check", "lint:wire:header-names"]);
    // `lint` is owned; `lint:wire:header-names` merely starts with it. A prefix
    // match here would silently drop nineteen boundary guards.
    expect(OWNED_BY_ANOTHER_LANE.get("lint")).toBe("runtime-lint");
    expect(OWNED_BY_ANOTHER_LANE.get("typecheck")).toBe("tc-runtime");
    expect([...OWNED_BY_ANOTHER_LANE.keys()].toSorted((left, right) => left.localeCompare(right))).toEqual([
      "lint",
      "typecheck",
    ]);
  });

  it("refuses a step it cannot read, naming it, instead of skipping it", () => {
    // Fail closed. A step this cannot parse is a check that would silently
    // stop running -- the exact failure the lane exists to end.
    expect(() => checkChainSteps(withCheck("pnpm format:check && node scripts/whatever.mjs"))).toThrow(
      /cannot read the check step `node scripts\/whatever\.mjs`/u,
    );
    expect(() => checkChainSteps(withCheck("pnpm test -- --changed"))).toThrow(/cannot read the check step/u);
    expect(() => checkChainSteps(JSON.stringify({ scripts: {} }))).toThrow(/no `check` script/u);
  });

  it("reads THIS package's real chain, and every step it yields is a real script", () => {
    // The control that the parser is aimed at the file that exists: a rule
    // proven only against hand-written fixtures can be pointed at nothing.
    const text = packageJsonText();
    const scripts = (JSON.parse(text) as { scripts: Record<string, string> }).scripts;
    const steps = boundarySteps(text);
    expect(steps.length).toBeGreaterThanOrEqual(25);
    for (const step of steps) {
      expect(scripts[step], `${step} is not a script in package.json`).toBeDefined();
    }
    expect(steps).not.toContain("typecheck");
    expect(steps).not.toContain("lint");
    expect(steps).toContain("lint:paths:comparison-centralised");
    expect(steps).toContain("check:pi-patch-pins");
    // The RPC reference page, which nothing checked until it was 29 methods behind (2026-11-18).
    expect(steps).toContain("check:rpc-methods-doc");
  });
});
