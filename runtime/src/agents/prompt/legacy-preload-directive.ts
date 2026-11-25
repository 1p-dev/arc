import nodePath from "node:path";

/**
 * The legacy preload directive: a fallback for an agent whose skill tiers
 * force-load nothing but whose profile still names `preloadSkills`. It sits in
 * the cached system block, so it takes no per-turn input (ruling of
 * 2026-09-11, nothing volatile in the cached prompt). It was shown on the
 * first turn only, which moved the cached prefix between turns 1 and 2 and
 * re-wrote the whole cache on turn 2 (A-1125-69); the text now holds on every
 * turn, so it says to read a skill only if it has not been read yet.
 */
export function renderLegacyPreloadDirective(params: {
  /** True when the shared, role and agent skill sections are all empty. */
  noForceLoadedSkills: boolean;
  /** The prompt config's `plugin.skillPreload`. */
  skillPreload: boolean;
  /** The profile's `preloadSkills`, read only when the fallback applies. */
  preloadSkillNames: () => string[];
  /** The managed skills directory the paths are listed under. */
  skillsDir: string;
}): string {
  if (!params.noForceLoadedSkills || !params.skillPreload) {
    return "";
  }
  const names = params.preloadSkillNames();
  if (names.length === 0) {
    return "";
  }
  return [
    "## Preloaded Skills (MANDATORY)",
    "",
    "Before you start work, read each of these skills with the `read` tool, unless you have already read it in this conversation. They contain domain-specific protocols for your role:",
    "",
    ...names.map((name) => `- \`${nodePath.join(params.skillsDir, name, "SKILL.md")}\``),
    "",
  ].join("\n");
}
