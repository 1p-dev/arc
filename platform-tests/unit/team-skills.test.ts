/**
 * The skills that tell agents about teams (private-repo 1p/plans/teams/PLAN.md,
 * "Skills" and "What goes").
 *
 * A team used to be a page of prose in a skill (`team-skill`, a sub-team's
 * `team-<name>-skill`), kept by the `team-management` skill, and every agent
 * carried a rule to load the page before work a teammate might own. That filled
 * every agent's context whether or not it needed the page. Teams are in Player
 * One's database now: `team_list` reads them and a `teammate` start that names no
 * agent places the work. So no shipped skill may send an agent to a team page,
 * `nano-team`, which every agent but a coding one carries on every turn, stays
 * three lines, and `team-management` is pruned from installs and stripped from
 * stored prompt configs.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  DEPRECATED_FORCE_LOADED_SKILLS,
  RETIRED_HINTED_SKILLS,
  getDefaultConfig,
  getEffectiveSkillsConfig,
  type PromptConfig,
} from "../../runtime/src/agents/prompt-config/config.js";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const assets = join(root, "runtime/assets");
const read = (path: string) => readFileSync(join(root, path), "utf8");
/** The text after the front matter: what the prompt carries. */
const body = (text: string) => text.slice(text.indexOf("\n---", 3) + 4);

/** Every Markdown file shipped in a skill tree or a forge template. */
function shippedMarkdown(): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith(".md")) files.push(path);
    }
  };
  for (const tree of ["skills", "skill-data", "skills-agent", "templates"]) walk(join(assets, tree));
  return files;
}

describe("no shipped skill sends an agent to a team page", () => {
  const files = shippedMarkdown();
  const pointers: Array<[string, RegExp]> = [
    ["the root team page", /\bteam-skill\b/],
    ["a sub-team page", /team-<[^>]+>-skill/],
    ["the retired team-management skill", /\bteam-management\b/],
    ["a team page", /\bteam pages?\b/i],
    ["a team page's roster table", /\| Agent \| Key \| Does \|/],
  ];

  it("reads the trees", () => {
    expect(files.length).toBeGreaterThan(300);
  });

  it.each(pointers)("no file names %s", (_what, pattern) => {
    const hits = files.filter((file) => pattern.test(readFileSync(file, "utf8"))).map((file) => relative(root, file));
    expect(hits).toEqual([]);
  });
});

describe("nano-team", () => {
  const text = body(read("runtime/assets/skill-data/nano-team/SKILL.md")).trim();

  it("is three lines, which every agent can afford on every turn", () => {
    const lines = text.split("\n").filter((line) => line.trim() !== "" && !line.startsWith("#"));
    expect(lines).toHaveLength(3);
    expect(Buffer.byteLength(text)).toBeLessThan(450);
  });

  it("says a role binds no one, that a start with no agent is placed, and where the rest is", () => {
    expect(text).toContain("binds no one");
    expect(text).toContain("Leave `agentId` off a `teammate` start and the work is placed");
    expect(text).toContain("`team-router` has the rest");
  });
});

// One rule at every size (Frank, 2026-11-16; private-repo
// 1p/plans/arc/decisions/2026-nov/the-protocol-2.md, "A manager names the agent,
// names a team, or lets placement choose"): a start names the agent, a team or
// nothing, in an arc as out of one, so the skills that say how a start finds
// its agent keep no second rule for an arc.
describe("a start finds its agent the same way inside an arc and out", () => {
  it.each([
    "runtime/assets/skill-data/nano-team/SKILL.md",
    "runtime/assets/skill-data/nano-delegate/SKILL.md",
    "runtime/assets/skills/team-router/SKILL.md",
  ])("%s gives an arc no rule of its own", (path) => {
    expect(body(read(path))).not.toMatch(/\b(?:inside|outside) (?:an arc|one)\b/i);
  });
});

describe("team-router and team-manage", () => {
  const router = read("runtime/assets/skills/team-router/SKILL.md");
  const manage = read("runtime/assets/skills/team-manage/SKILL.md");

  it("team-router is a map to the one home of each part, not a manual", () => {
    for (const route of ["`team_list`", "`delegate`", "`team-manage`", "`ui-teams`", "`among`", "`team`"]) {
      expect(router, route).toContain(route);
    }
    expect(body(router).trim().split("\n").length).toBeLessThan(30);
  });

  it("team-manage writes each member for placement and says who may change a team", () => {
    expect(manage).toContain("the decision model reads only each member's role, title, summary and description");
    expect(manage).toContain("only the main agent creates or deletes one");
    expect(manage).toContain("A member whose role in a team is manager changes that team");
    expect(manage).toContain("## Bringing an existing team in");
  });

  it("the common router and the agent router send teams there", () => {
    expect(read("runtime/assets/skills/common-router/SKILL.md")).toContain("→ `team-router`.");
    expect(read("runtime/assets/skills-agent/main/agent-router/SKILL.md")).toContain("| `team-manage` |");
  });
});

describe("team-management is retired", () => {
  /** The array literal that follows `const <name> = [`, up to its closing `];`. */
  const listIn = (text: string, name: string) => {
    const start = text.indexOf(`const ${name} = [`);
    expect(start, name).toBeGreaterThan(-1);
    return text.slice(start, text.indexOf("];", start));
  };

  it("ships in no tree, and the boot prune removes an installed copy", () => {
    for (const tree of ["skills", "skill-data", "skills-agent/main", "skills-agent/worker"]) {
      expect(existsSync(join(assets, tree, "team-management")), tree).toBe(false);
    }
    expect(listIn(read("runtime/scripts/build-skills-index.mjs"), "RETIRED_UNIVERSAL")).toContain('"team-management"');
    expect(listIn(read("runtime/src/agents/skills/sync.ts"), "RETIRED_UNIVERSAL_SKILLS")).toContain('"team-management"');
  });

  it("is stripped from a stored prompt config, force-loaded or hinted", () => {
    expect(DEPRECATED_FORCE_LOADED_SKILLS).toContain("team-management");
    expect(RETIRED_HINTED_SKILLS).toContain("team-management");
    const stored: PromptConfig = {
      ...getDefaultConfig("worker"),
      skills: { forceLoaded: ["team-management"], hinted: ["team-management", "keep"] },
    };
    const effective = getEffectiveSkillsConfig(stored, "ada");
    expect(effective.forceLoaded).not.toContain("team-management");
    expect(effective.hinted).toEqual(["keep"]);
  });
});
