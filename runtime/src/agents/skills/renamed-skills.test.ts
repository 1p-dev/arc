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
import { GENERATED_SKILLS, RENAMED_SKILLS, RETIRED_SKILL_CATALOGUES, SKILL_CATALOGUE } from "./renamed-skills.js";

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
