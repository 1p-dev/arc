/**
 * What the platform's assistant is told about the Teams page, held to the page
 * and to the runtime.
 *
 * The facts the `ui-teams` skill says again have no import path to their
 * owners: the limits are the runtime's (`TEAM_LIMITS`), the routes and tabs are
 * the page's, and the pages that lead to the skill (the Manage router, the
 * sitemap, the page directory, the sidebar and interface tours) are prose. A
 * limit changed, a tab renamed or a directory left without Teams would leave
 * every assistant answering from a page that is no longer there, and nothing
 * else would fail. The files are read from the repository; the UI cannot be
 * imported from here, so its sources are read as text.
 */

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { TEAM_LIMITS } from "../../runtime/src/teams/types.js";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const read = (relative: string) => readFileSync(join(root, relative), "utf8");

const SKILL_PATH = "runtime/assets/skill-data/ui-teams/SKILL.md";
const skill = read(SKILL_PATH);

describe("the ui-teams skill", () => {
  it("is a child of the Manage router", () => {
    const head = skill.slice(0, skill.indexOf("\n---", 3));
    expect(head).toMatch(/^name: ui-teams$/m);
    expect(head).toMatch(/^parent: ui-manage$/m);
  });

  it("says the runtime's limits as the page enforces them", () => {
    const { name, role, title, summary, description, members } = TEAM_LIMITS;
    expect(skill).toContain(
      `name ${name} characters, role ${role}, title ${title}, summary ${summary}, description ${description.toLocaleString("en-US")}`,
    );
    expect(skill).toContain(`at most ${members} members`);
    expect(skill).toContain(`any text up to ${role} characters`);
  });

  it("names every route and tab the page has, and no page tool or event", () => {
    const app = read("ui/src/App.tsx");
    for (const route of ["/manage/teams", "/manage/teams/:teamId", "/manage/teams/:teamId/:tab"]) {
      expect(app, route).toContain(`path="${route}"`);
    }
    const tabs = /TEAM_PAGE_TABS = \[([^\]]*)\]/.exec(read("ui/src/pages/teams/team-routes.ts"))?.[1] ?? "";
    // The members are on the team's first tab, at the bare path; Projects is the only other tab.
    expect(tabs.match(/"(\w+)"/g)?.map((tab) => tab.replaceAll('"', ""))).toEqual(["team", "projects"]);
    const named = ["/manage/teams", "/manage/teams/<teamId>", "/manage/teams/<teamId>/projects", "/project/manage/team"];
    for (const route of named) {
      expect(skill, route).toContain(`\`${route}\``);
    }
    expect(skill).not.toMatch(/teams\.(list|get|create|update|delete|member|changed)/);
    expect(skill).not.toContain("\u2014");
  });
});

describe("the pages that lead to the ui-teams skill", () => {
  it("every Teams definition on the page names the skill: the list, the team's first tab and its Projects tab", () => {
    const assist = read("ui/src/pages/teams/teams-assist.ts");
    expect(assist).toContain('const TEAMS_SKILLS = ["ui-teams"];');
    const definitions = assist.match(/^\s+coverage: \{ level:/gm) ?? [];
    expect(definitions).toHaveLength(3);
    expect(assist.match(/skills: TEAMS_SKILLS,/g)).toHaveLength(definitions.length);
  });

  it("the Manage router, the sitemap, the page directory and the tours list Teams after Agents", () => {
    const router = read("runtime/assets/skill-data/ui-manage/SKILL.md");
    expect(router).toMatch(/\| Agents \(`\/agents`\)[^\n]*\n\| Teams \(`\/manage\/teams`\) \| the `ui-teams` skill \|/);
    const sitemap = read("runtime/assets/skills/ui-assistant-sitemap/SKILL.md");
    expect(sitemap).toMatch(/\| Agents \(`\/agents`\)[^\n]*\n\| Teams \(`\/manage\/teams`[^\n]*`ui-teams` \|/);
    expect(read("runtime/assets/skill-data/ui-layout/SKILL.md")).toMatch(/- \*\*Manage\*\* -- [^\n]*\bAgents, Teams, Project\b/);
    const tour = read("runtime/assets/skill-data/player-one-ui/SKILL.md");
    expect(tour).toMatch(/\| \*\*Agents\*\* \|[^\n]*\n\| \*\*Teams\*\* \| `\/manage\/teams` \|/);
    const pages = read("runtime/assets/skills/web-ui-pages/SKILL.md");
    for (const route of ["/manage/teams", "/manage/teams/<teamId>", "/manage/teams/<teamId>/<tab>", "/project/manage/team"]) {
      expect(pages, route).toContain(`| \`${route}\` |`);
    }
  });
});
