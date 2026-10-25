import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hasHostRules, HOST_RULES_FRAME, prependHostRules } from "./first-prompt.js";
import { renderHostRuleBlocks, resetHostRulesForTest } from "./host-rules.js";
import { FIXTURE_HOST_RULES, operatorPackageStub, writeHostRulesPackage } from "./package.test-fixtures.js";

const GUARD_HEADER = "## nano-guard/SKILL.md\n\n# Guard rules";

let base: string;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "first-prompt-"));
  resetHostRulesForTest();
});

afterEach(() => {
  delete process.env.PLAYER_ONE_BUNDLED_SKILLS_DIR;
  resetHostRulesForTest();
  fs.rmSync(base, { recursive: true, force: true });
});

describe("the host's rules on a session's first prompt", () => {
  it("sends the bundled guard alone on an install with no packages", () => {
    const sent = prependHostRules("Fix the failing test.", [operatorPackageStub("skills-only")]);
    expect(hasHostRules([])).toBe(true);
    expect(sent).toBe(`${HOST_RULES_FRAME}\n\n${renderHostRuleBlocks([])}\n\n---\n\nFix the failing test.`);
    expect(sent.startsWith(`${HOST_RULES_FRAME}\n\n${GUARD_HEADER}`)).toBe(true);
    expect(sent).not.toContain("disable-model-invocation");
  });

  it("leads with the frame, the package's replacement guard and its additions, then a divider and the task", () => {
    const sent = prependHostRules("Fix the failing test.", [writeHostRulesPackage(base)]);
    expect(sent).toBe(`${HOST_RULES_FRAME}\n\n${FIXTURE_HOST_RULES}\n\n---\n\nFix the failing test.`);
  });

  it("names no host path, and keeps the prefix before the task byte-identical", () => {
    const packages = [writeHostRulesPackage(base)];
    const first = prependHostRules("a", packages);
    expect(first).not.toContain(base);
    expect(first).not.toContain("skill-data");
    expect(prependHostRules("a", packages)).toBe(first);
    // The prefix before the task is the same whatever the task is, so it can be cached.
    expect(prependHostRules("b", packages).slice(0, -1)).toBe(first.slice(0, -1));
  });

  it("sends the package's rules alone, or nothing, when the bundled guard is missing", () => {
    process.env.PLAYER_ONE_BUNDLED_SKILLS_DIR = path.join(base, "no-bundle", "skills");
    expect(prependHostRules("a", [])).toBe("a");
    expect(hasHostRules([])).toBe(false);
    expect(prependHostRules("a", [writeHostRulesPackage(base)])).toBe(
      [HOST_RULES_FRAME, FIXTURE_HOST_RULES, "---", "a"].join("\n\n"),
    );
  });
});
