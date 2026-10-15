import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

// Runs code in another process, which no import graph shows.
it("starts a process", () => {
  expect(spawnSync(process.execPath, ["-e", "process.exit(0)"]).status).toBe(0);
});
