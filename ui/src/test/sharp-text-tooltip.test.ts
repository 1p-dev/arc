import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

/** Text on a popup's layer is sharp on Windows only over an opaque fill of the wrapper's own (cleartype-guards.test.ts). */
it("a tooltip's wrapper is filled in both states a Radix tooltip opens in", () => {
  const css = readFileSync("src/index.css", "utf8");
  const rule = css.match(/\[data-radix-popper-content-wrapper\]:has\(> :is\(([^)]*)\)\) \{([^}]*)\}/);
  expect(rule).not.toBeNull();
  for (const state of ["delayed-open", "instant-open"]) expect(rule![1]).toContain(`[data-state="${state}"]`);
  expect(rule![2].trim()).toBe("background-color: hsl(var(--popover));");
});
