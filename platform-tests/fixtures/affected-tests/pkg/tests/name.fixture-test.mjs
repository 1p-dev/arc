import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// Reads a module as text and never imports it: only the reference rule
// connects this test to it.
it("reads src/read-by-name.mjs by name", () => {
  expect(readFileSync(new URL("../src/read-by-name.mjs", import.meta.url), "utf8")).toContain("never imported");
});
