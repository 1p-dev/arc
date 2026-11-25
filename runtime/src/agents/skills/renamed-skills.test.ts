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

// A skill that names a retired skill works only while the alias does: the arc names expire two releases on, and on
// 2026-11-17 `arc-coding` still named `arc-hand-down`, `arc-repository` and `arc-stopping`.
describe("every shipped skill", () => {
  const skillFiles = (dir: string): string[] =>
    fs.existsSync(dir)
      ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
          const full = path.join(dir, entry.name);
          return entry.isDirectory() ? skillFiles(full) : entry.name === "SKILL.md" ? [full] : [];
        })
      : [];

  it("names another skill by the name it ships under now", () => {
    const files = ["skills", "skill-data", "skills-agent", "templates"].flatMap((dir) =>
      skillFiles(path.join(bundle, dir)),
    );
    expect(files.length).toBeGreaterThan(100);
    const offenders: string[] = [];
    for (const file of files) {
      // `arc-review` is parked (Frank and mc, 24 Nov 2026: left as it was in the arc skills redesign), so the old arc
      // names it holds wait for it to be taken up again.
      if (path.relative(bundle, file) === path.join("skill-data", "arc-review", "SKILL.md")) {
        continue;
      }
      const lines = fs.readFileSync(file, "utf8").split("\n");
      lines.forEach((line, index) => {
        // A `# dev` frontmatter comment is not loaded, and may say what a skill was called.
        if (line.trimStart().startsWith("# dev")) {
          return;
        }
        for (const match of line.matchAll(/`([a-z0-9][a-z0-9-]*)`/g)) {
          const name = match[1];
          if (name && Object.hasOwn(RENAMED_SKILLS, name)) {
            offenders.push(`${path.relative(bundle, file)}:${index + 1} names ${name} (now ${RENAMED_SKILLS[name]})`);
          }
        }
      });
    }
    expect(offenders).toEqual([]);
  });
});

// The readers an installation that has run the boot migration still has: a load, a pin and the prompt.
describe("the name a skill ships under now", () => {
  it("is the product's rename, then the skill's own, and any other name as it is", () => {
    expect(currentSkillName("rider-router")).toBe("sidekick-router");
    expect(currentSkillName("arc-common")).toBe("arc-worker");
    expect(currentSkillName("arc-worker")).toBe("arc-worker");
    expect(currentSkillName("constructor")).toBe("constructor");
  });

  it("gives a retired name as its successor when nothing answers to it and the successor does, each skill once", async () => {
    const ships = async (name: string) => name === "arc-worker";
    expect(await skillNamesNow(["arc-common", "arc-worker", "arc-harness"], ships)).toEqual(["arc-worker"]);
    // An operator's own skill under the old name wins.
    expect(await skillNamesNow(["arc-common"], async () => true)).toEqual(["arc-common"]);
    // With neither answering, the name stays as it was asked, so a miss names it.
    expect(await skillNamesNow(["arc-common"], async () => false)).toEqual(["arc-common"]);
  });

  it("looks up only a renamed name, so a turn pays nothing for the rest", async () => {
    const asked: string[] = [];
    await skillNamesNow(["nano-loop", "arc-common", "arc-lead"], async (name) => {
      asked.push(name);
      return name === "arc-worker";
    });
    expect(asked).toEqual(["arc-common", "arc-worker"]);
  });
});
