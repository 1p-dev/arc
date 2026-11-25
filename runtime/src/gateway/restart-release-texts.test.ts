import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The base prompt's restart line (the `nano-misc` skill, loaded by every agent)
 * says the same thing as the count-3 notice (`active-runs.ts`): stop unless the
 * operator says to continue, or Arc's runtime says the session's lead or the
 * operator's chat released it (A-1125-32). One small change to a line Frank
 * reviews, so the line is pinned word for word.
 */

const NANO_MISC = path.resolve(import.meta.dirname, "../../assets/skill-data/nano-misc/SKILL.md");

describe("the nano-misc restart line", () => {
  it("stops at three consecutive recovery restarts unless the operator, or a release notice from Arc, says to continue", () => {
    const lines = fs.readFileSync(NANO_MISC, "utf8").split("\n");
    const line = lines.find((entry) => entry.startsWith("- A `gateway-restart` system entry is recorded"));
    expect(line).toBeDefined();
    expect(line).toContain("A second restart is still a continuation.");
    expect(line).toContain(
      "At three or more consecutive recovery restarts, stop unless the operator explicitly tells you to continue despite them, " +
        "or a `gateway-restart-released` notice from Arc says your lead or the operator's chat released you.",
    );
  });
});
