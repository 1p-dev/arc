import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stripFrontmatter } from "../../agents/prompt/file-blocks.js";
import { resolveBundledSkillsDir } from "../../agents/skills/bundled-dir.js";
import { playerOneConfigHomePath, resolvePlayerOneCustomSkillsDir } from "../../canon/paths.js";
import { renderHostRuleBlocks, resetHostRulesForTest } from "./host-rules.js";
import {
  FIXTURE_ADDED_SKILL,
  FIXTURE_HOST_RULES,
  operatorPackageStub,
  writeHostRulesPackage,
} from "./package.test-fixtures.js";

/** The bundled guard as the force-loaded block renders it: the bytes a self-hosted install sends. */
function bundledGuardBlock(): string {
  const file = path.join(resolveBundledSkillsDir() ?? "", "..", "skill-data", "nano-guard", "SKILL.md");
  return `## nano-guard/SKILL.md\n\n${stripFrontmatter(fs.readFileSync(file, "utf8"))}`;
}

let base: string;
let previousHome: string | undefined;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "host-rules-"));
  previousHome = process.env.PLAYER_ONE_HOME;
  process.env.PLAYER_ONE_HOME = path.join(base, "home");
  resetHostRulesForTest();
});

afterEach(() => {
  if (previousHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = previousHome;
  }
  delete process.env.PLAYER_ONE_BUNDLED_SKILLS_DIR;
  resetHostRulesForTest();
  fs.rmSync(base, { recursive: true, force: true });
});

function placeSkill(dir: string, name: string, body: string): void {
  fs.mkdirSync(path.join(dir, name), { recursive: true });
  fs.writeFileSync(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\n---\n\n${body}\n`);
}

describe("the host rules", () => {
  it("are the bundled guard alone on an install with no packages", () => {
    const rules = renderHostRuleBlocks([]);

    expect(rules).toBe(bundledGuardBlock());
    expect(rules).not.toContain("disable-model-invocation");
  });

  it("take a package's replacement in the guard's slot, then its additions", () => {
    expect(renderHostRuleBlocks([writeHostRulesPackage(base)])).toBe(FIXTURE_HOST_RULES);
  });

  it("never read a workspace, custom, global or child copy of a host rule", () => {
    placeSkill(resolvePlayerOneCustomSkillsDir(), "nano-guard", "CUSTOM GUARD");
    placeSkill(playerOneConfigHomePath("skills"), "nano-guard", "GLOBAL GUARD");
    placeSkill(playerOneConfigHomePath("skill-data"), "nano-guard", "CHILD GUARD");
    placeSkill(playerOneConfigHomePath("skills"), FIXTURE_ADDED_SKILL, "GLOBAL ADDITION");

    const withoutPackage = renderHostRuleBlocks([]);
    const missingAddition = renderHostRuleBlocks([
      operatorPackageStub("acme-cloud", { forceLoadAdd: [FIXTURE_ADDED_SKILL] }),
    ]);

    expect(withoutPackage).toBe(bundledGuardBlock());
    expect(missingAddition).toBe(bundledGuardBlock());
    expect(missingAddition).not.toContain("GLOBAL ADDITION");
  });

  it("render each package's additions in id order, a name claimed twice once", () => {
    const alpha = operatorPackageStub("alpha", {
      skillDataDir: path.join(base, "alpha", "skill-data"),
      forceLoadAdd: ["nano-alpha", "nano-shared"],
    });
    const beta = operatorPackageStub("beta", {
      skillDataDir: path.join(base, "beta", "skill-data"),
      forceLoadAdd: ["nano-shared", "nano-beta"],
    });
    placeSkill(alpha.skillDataDir as string, "nano-alpha", "ALPHA");
    placeSkill(alpha.skillDataDir as string, "nano-shared", "SHARED FROM ALPHA");
    placeSkill(beta.skillDataDir as string, "nano-shared", "SHARED FROM BETA");
    placeSkill(beta.skillDataDir as string, "nano-beta", "BETA");

    const rules = renderHostRuleBlocks([alpha, beta]);

    expect(rules.match(/^## [^\n]+$/gm)).toEqual([
      "## nano-guard/SKILL.md",
      "## nano-alpha/SKILL.md",
      "## nano-shared/SKILL.md",
      "## nano-beta/SKILL.md",
    ]);
    expect(rules).toContain("SHARED FROM ALPHA");
    expect(rules).not.toContain("SHARED FROM BETA");
  });

  it("are empty when neither a package nor the bundle holds any of them", () => {
    process.env.PLAYER_ONE_BUNDLED_SKILLS_DIR = path.join(base, "no-bundle", "skills");

    expect(renderHostRuleBlocks([])).toBe("");
    expect(renderHostRuleBlocks([writeHostRulesPackage(base)])).toBe(FIXTURE_HOST_RULES);
  });

  it("name no host path, and are read once for a package set", () => {
    const packages = [writeHostRulesPackage(base)];
    const first = renderHostRuleBlocks(packages);
    fs.rmSync(path.join(base, "acme-cloud"), { recursive: true });

    expect(first).not.toContain(base);
    expect(first).not.toContain("skill-data");
    expect(renderHostRuleBlocks(packages)).toBe(first);
  });
});
