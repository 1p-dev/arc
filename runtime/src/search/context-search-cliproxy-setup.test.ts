import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parseFrontmatter } from "../agents/skills/frontmatter.js";
import { clearWorkspaceSkillScanCache, listSearchableSkills, searchSkills } from "../agents/skills/sync.js";

/**
 * `cliproxy-setup` ships as a universal deferred skill under `skills/` (not a
 * hidden `skill-data/` child) so `skills_search` and `context_search` find it
 * directly when an agent asks to set up a CLIProxyAPI router or private router.
 */

const ASSETS = fileURLToPath(new URL("../../assets/", import.meta.url));
const SKILLS_DIR = path.join(ASSETS, "skills");

afterEach(() => {
  clearWorkspaceSkillScanCache();
});

describe("cliproxy-setup skill discoverability", () => {
  it("ships under skills/ with no parent so context_search indexes it", async () => {
    const file = path.join(SKILLS_DIR, "cliproxy-setup", "SKILL.md");
    expect(fs.existsSync(file)).toBe(true);
    const fm = parseFrontmatter(fs.readFileSync(file, "utf8"));
    expect(fm.name).toBe("cliproxy-setup");
    expect(fm.tier).toBe("deferred");
    expect(fm.parent).toBeUndefined();

    const catalogue = await listSearchableSkills(SKILLS_DIR);
    expect(catalogue.map((skill) => skill.name)).toContain("cliproxy-setup");
  });

  it.each(["set up a CLIProxyAPI router", "private router"])(
    "finds cliproxy-setup among the first three shipped skills: %s",
    async (request) => {
      const found = await searchSkills(request, 3, SKILLS_DIR);
      expect(found.map((skill) => skill.name)).toContain("cliproxy-setup");
    },
  );
});
