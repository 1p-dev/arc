import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "../..");

describe("main update terminal policy", () => {
  it("releases the reduced site for partial and operator-deferred outcomes", () => {
    const skill = fs.readFileSync(
      path.join(repoRoot, "plugin", "skills-agent", "main", "main-update", "SKILL.md"),
      "utf8",
    );

    expect(skill).toContain('outcome: "complete | partial | operator-deferred"');
    expect(skill).toContain("Every terminal path releases the gate");
    expect(skill).toContain("## Platform update follow-up");
    expect(skill).not.toContain("There is no skip path");
    expect(skill).not.toContain("leaving the gate open is correct");
  });

  it("requires exact Memory Space identity and effective force verification in 0.3.87", () => {
    const update = fs.readFileSync(
      path.join(repoRoot, "updates", "2026", "0.3.87.md"),
      "utf8",
    );

    expect(update).toContain("memory_system_get.system.fold_project_id");
    expect(update).toContain("memory_system_rebuild_fold");
    expect(update).toContain("requested_force: true");
    expect(update).toContain("effective_force: true");
    expect(update).toContain("live process environment");
    expect(update).toContain("about two minutes");
  });
});
