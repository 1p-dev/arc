import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  ROLE_HINT_DEFAULTS,
  getDefaultForceLoadedSkills,
  getDefaultHintedSkills,
} from "../../runtime/src/agents/prompt-config/config.js";

// A hinted skill is a catalogue row the agent pays for on every turn. It earns
// that row only when nothing the role already force-loads names it: a skill a
// nano body points at (`load \`schedule-router\``) is reached for free, so
// hinting it again is duplicate prompt cost. This pins the rule for every role
// that ships default hints.

const root = join(__dirname, "../..");
const assets = join(root, "runtime/assets");
const skillRoots = [
  join(assets, "skills"),
  join(assets, "skill-data"),
  ...readdirSync(join(assets, "skills-agent"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(assets, "skills-agent", entry.name)),
];

function skillBody(name: string): string {
  for (const dir of skillRoots) {
    const path = join(dir, name, "SKILL.md");
    if (existsSync(path)) {
      return readFileSync(path, "utf8");
    }
  }
  throw new Error(`bundled skill not found: ${name}`);
}

const rolesWithHints = Object.keys(ROLE_HINT_DEFAULTS).filter((role) => getDefaultHintedSkills(role).length > 0);

describe("default hinted skills are not already reachable from the force-loaded text", () => {
  it("covers the roles that ship hints", () => {
    expect(rolesWithHints).toEqual(expect.arrayContaining(["main", "coordinator", "flowdown-compiler", "designer"]));
  });

  for (const role of rolesWithHints) {
    it(`${role}: no hint is force-loaded or named by a force-loaded body`, () => {
      const forceLoaded = getDefaultForceLoadedSkills(role);
      const hinted = getDefaultHintedSkills(role);
      const forceLoadedText = forceLoaded.map(skillBody).join("\n");

      for (const name of hinted) {
        expect(forceLoaded, `${name} is hinted and force-loaded for ${role}`).not.toContain(name);
        expect(forceLoadedText, `${name} is hinted for ${role} but a force-loaded body already names it`).not.toContain(
          `\`${name}\``,
        );
        // The hint must resolve to a bundled skill, or the row renders with no description.
        expect(() => skillBody(name)).not.toThrow();
      }
    });
  }
});
