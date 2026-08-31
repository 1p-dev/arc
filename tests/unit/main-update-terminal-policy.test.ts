import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "../..");

describe("main update terminal policy", () => {
  it("releases the reduced site for partial and operator-deferred outcomes", () => {
    const skill = fs.readFileSync(
      path.join(repoRoot, "easyclaw", "assets", "skills-agent", "main", "main-update", "SKILL.md"),
      "utf8",
    );

    expect(skill).toContain('outcome: "complete | partial | operator-deferred"');
    expect(skill).toContain("Every terminal path releases the gate");
    expect(skill).toContain("## Platform update follow-up");
    expect(skill).not.toContain("There is no skip path");
    expect(skill).not.toContain("leaving the gate open is correct");
  });
});
