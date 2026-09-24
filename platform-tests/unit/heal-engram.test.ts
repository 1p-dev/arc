import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

function readSkill(relativePath: string): string {
  return readFileSync(resolve(process.cwd(), "../runtime/assets", relativePath), "utf8");
}

describe("heal-engram routing and authority", () => {
  it("routes Engram faults to a focused read-first child", () => {
    const router = readSkill("skills/heal/SKILL.md");
    const child = readSkill("skill-data/heal-engram/SKILL.md");

    expect(router).toContain("`heal-engram`");
    expect(child).toContain("Start with `engram_status`");
    expect(child).toContain("`memory_system_rescan`");
    expect(child).toContain("`memory_system_attach_fold`");
    expect(child).toContain(
      "Only the operator may clear a cooldown, resume a paused Memory Space or re-enable the global circuit",
    );
    expect(child).toContain("No agent tool may perform either action");
    expect(child).toContain("Do not bypass the runtime with raw database or unscoped filesystem edits");
  });
});
