/**
 * The legacy preload directive sits in the cached system block, so turn 1 and
 * turn 2 of one session must get the same bytes (A-1125-69). It was gated on
 * the first turn, which moved the cached prefix on turn 2. The directive now
 * takes no per-turn input, and its text holds on a later turn too.
 */
import { describe, expect, it, vi } from "vitest";
import { renderLegacyPreloadDirective } from "./legacy-preload-directive.js";

const fallback = {
  noForceLoadedSkills: true,
  skillPreload: true,
  preloadSkillNames: () => ["research", "writing"],
  skillsDir: "/managed/skills",
};

describe("the legacy preload directive", () => {
  it("is the same block on turn 1 and turn 2 of a session", () => {
    // What the hook hands it on each turn: nothing that names the turn.
    const turn1 = renderLegacyPreloadDirective({ ...fallback });
    const turn2 = renderLegacyPreloadDirective({ ...fallback });

    expect(turn2).toBe(turn1);
    expect(turn1).toContain("## Preloaded Skills (MANDATORY)");
    expect(turn1).toContain("- `/managed/skills/research/SKILL.md`");
    expect(turn1).toContain("- `/managed/skills/writing/SKILL.md`");
    // Right on a later turn as well: a skill already read is not read again.
    expect(turn1).toContain("unless you have already read it in this conversation");
  });

  it("is empty, without reading the profile, when the agent force-loads skills or preload is off", () => {
    const preloadSkillNames = vi.fn(() => ["research"]);

    expect(renderLegacyPreloadDirective({ ...fallback, noForceLoadedSkills: false, preloadSkillNames })).toBe("");
    expect(renderLegacyPreloadDirective({ ...fallback, skillPreload: false, preloadSkillNames })).toBe("");
    expect(preloadSkillNames).not.toHaveBeenCalled();
  });

  it("is empty when the profile names no skills", () => {
    expect(renderLegacyPreloadDirective({ ...fallback, preloadSkillNames: () => [] })).toBe("");
  });
});
