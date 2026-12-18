// The placement-stop card (a `pool-assign` request with `targetKind: "placement-stop"`) draws its words in the UI
// (ui/src/components/permissions/pool-assign-change.ts), which keeps its own copy of the default and the upper bound:
// the UI module imports through its `@/` aliases, so it is read as text rather than loaded. A default changed here
// without the UI's copy would show the operator one stop on the card while the placer used another.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_PLACEMENT_STOP_PERCENT_LEFT, MAX_PLACEMENT_STOP_PERCENT_LEFT } from "./placement-stop.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(
  here,
  "..",
  "..",
  "..",
  "ui",
  "src",
  "components",
  "permissions",
  "pool-assign-change.ts",
);

function uiConstant(source: string, name: string): number | undefined {
  const match = new RegExp(`const ${name} = (\\d+);`, "u").exec(source);
  return match ? Number(match[1]) : undefined;
}

describe("the placement stop, runtime and UI", () => {
  it("has the same default and upper bound on the card as in the placer", () => {
    const source = readFileSync(uiModule, "utf8");
    expect(uiConstant(source, "DEFAULT_PLACEMENT_STOP_PERCENT_LEFT")).toBe(DEFAULT_PLACEMENT_STOP_PERCENT_LEFT);
    expect(uiConstant(source, "MAX_PLACEMENT_STOP_PERCENT_LEFT")).toBe(MAX_PLACEMENT_STOP_PERCENT_LEFT);
  });
});
