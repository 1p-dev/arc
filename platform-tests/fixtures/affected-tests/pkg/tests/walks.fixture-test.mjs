import { readdirSync } from "node:fs";
import { expect, it } from "vitest";

// Walks a directory and imports nothing in it: only the walker rule connects
// this test to the files there.
it("walks src/walked", () => {
  expect(readdirSync(new URL("../src/walked", import.meta.url))).toContain("item.mjs");
});
