/**
 * The rename map the stale-reference migration rewrites by (#899) is pinned
 * to the bundle this tree ships: every old name is gone from it, and every new
 * name is in it (or generated at boot). A later rename of a successor, or a
 * retired name coming back, fails here instead of rewriting agents to a name
 * that does not exist.
 */

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolvePlayerOneBundledContentDir } from "../../canon/bundled-content-dir.js";
import { AGENT_SKILL_ROLES } from "./agent-skill-role.js";
import {
  currentSkillName,
  GENERATED_SKILLS,
  RENAMED_SKILLS,
  RETIRED_SKILL_CATALOGUES,
  SKILL_CATALOGUE,
  skillNamesNow,
} from "./renamed-skills.js";

const bundle = resolvePlayerOneBundledContentDir("");
const shipped = (name: string) =>
  [
    path.join(bundle, "skills", name),
    path.join(bundle, "skill-data", name),
    ...AGENT_SKILL_ROLES.map((role) => path.join(bundle, "skills-agent", role, name)),
  ].some((dir) => fs.existsSync(path.join(dir, "SKILL.md")));

describe("RENAMED_SKILLS", () => {
  it("reads a real bundle", () => {
    expect(shipped("job-worker")).toBe(true);
  });

  it.each(Object.entries(RENAMED_SKILLS))("%s is no longer shipped, and %s is", (from, to) => {
    expect(shipped(from)).toBe(false);
    expect(shipped(to) || GENERATED_SKILLS.includes(to)).toBe(true);
  });

  it("sends the per-audience catalogues to the generated one", () => {
    for (const name of RETIRED_SKILL_CATALOGUES) {
      expect(RENAMED_SKILLS[name]).toBe(SKILL_CATALOGUE);
    }
  });
});

// The readers an installation that has run the boot migration still has: a load, a pin and the prompt.
describe("the name a skill ships under now", () => {
  it("is the product's rename, then the skill's own, and any other name as it is", () => {
    expect(currentSkillName("rider-router")).toBe("sidekick-router");
    expect(currentSkillName("arc-worker")).toBe("arc-common");
    expect(currentSkillName("arc-common")).toBe("arc-common");
    expect(currentSkillName("constructor")).toBe("constructor");
  });

  it("gives a retired name as its successor when nothing answers to it and the successor does, each skill once", async () => {
    const ships = async (name: string) => name === "arc-common";
    expect(await skillNamesNow(["arc-worker", "arc-common", "arc-deep-dive"], ships)).toEqual(["arc-common"]);
    // An operator's own skill under the old name wins.
    expect(await skillNamesNow(["arc-worker"], async () => true)).toEqual(["arc-worker"]);
    // With neither answering, the name stays as it was asked, so a miss names it.
    expect(await skillNamesNow(["arc-worker"], async () => false)).toEqual(["arc-worker"]);
  });

  it("looks up only a renamed name, so a turn pays nothing for the rest", async () => {
    const asked: string[] = [];
    await skillNamesNow(["nano-loop", "arc-worker", "arc-manager"], async (name) => {
      asked.push(name);
      return name === "arc-common";
    });
    expect(asked).toEqual(["arc-worker", "arc-common"]);
  });
});
