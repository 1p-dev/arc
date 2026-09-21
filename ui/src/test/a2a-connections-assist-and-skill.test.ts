import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { CONNECTIONS_ASSIST_DEFS, connectionsAssistDefinitionId } from "@/components/connections/assist";
import {
  CONNECTIONS_BASE_PATH,
  CONNECTIONS_DEFAULT_TAB,
  CONNECTIONS_TAB_LABELS,
  CONNECTIONS_TAB_SLUGS,
  CONNECTIONS_TABS,
} from "@/components/connections/tabs";
import { tabRoutePath } from "@/lib/tab-routes";
import { siteAssistDefinitionSchema } from "@/site-assist/schema";

/**
 * What the platform's assistant is told about the Connections page, held to the
 * page itself.
 *
 * Two copies of one fact with no import path between them: the tabs and their
 * addresses live in `components/connections/tabs.ts`, and the `ui-connections`
 * skill, the sitemap and the two Admin directories say them again in prose for
 * an agent that cannot read the source. A tab renamed or re-addressed on the
 * page would otherwise leave every assistant sending people to an address that
 * falls back to the first tab, which looks like it worked.
 *
 * The files are read from the repository, relative to `ui/`, which is where
 * vitest runs.
 */
const SKILL = "../runtime/assets/skill-data/ui-connections/SKILL.md";
const SITEMAP = "../runtime/assets/skills/ui-assistant-sitemap/SKILL.md";
const ADMIN_ROUTER = "../runtime/assets/skill-data/ui-admin/SKILL.md";
const ADMIN_PAGES = "../runtime/assets/skills/admin-ui-pages/SKILL.md";

const routes = CONNECTIONS_TABS.map((tab) =>
  tabRoutePath(CONNECTIONS_BASE_PATH, CONNECTIONS_DEFAULT_TAB, tab, CONNECTIONS_TAB_SLUGS),
);

/** Every address under the page that a piece of prose names, in backticks. */
function namedRoutes(text: string): string[] {
  return [...text.matchAll(/`(\/admin\/connections[^`\s]*)`/g)].map((match) => match[1]!);
}

describe("the Connections page's assist definitions", () => {
  it("has one valid definition for every tab, each naming the page skill", () => {
    const ids = CONNECTIONS_TABS.map(connectionsAssistDefinitionId);
    expect(new Set(ids).size).toBe(CONNECTIONS_TABS.length);
    for (const id of ids) {
      const definition = CONNECTIONS_ASSIST_DEFS.find((entry) => entry.id === id);
      expect(definition, id).toBeDefined();
      expect(siteAssistDefinitionSchema.safeParse(definition).success, id).toBe(true);
      expect(definition?.skills).toEqual(["ui-connections"]);
      // The page greeted before it had tabs, and each tab still does.
      expect(definition?.panel?.autoOpen).toBe(true);
    }
    // And none left over for a tab that no longer exists.
    expect(CONNECTIONS_ASSIST_DEFS.map((entry) => entry.id).sort()).toEqual([...ids].sort());
  });

  it("never claims the assistant can do more than explain where a code is involved", () => {
    for (const tab of ["requests", "sharedWithYou", "sharedByYou"] as const) {
      const definition = CONNECTIONS_ASSIST_DEFS.find((entry) => entry.id === connectionsAssistDefinitionId(tab));
      expect(definition?.coverage.level).not.toBe("full");
      expect(`${definition?.coverage.notes} ${definition?.context}`).toMatch(/code/);
    }
  });
});

describe("the ui-connections skill and the directories that lead to it", () => {
  const skill = readFileSync(SKILL, "utf8");

  it("names every tab by its label and its real address, and no address that is not one", () => {
    for (const tab of CONNECTIONS_TABS) {
      expect(skill, CONNECTIONS_TAB_LABELS[tab]).toContain(CONNECTIONS_TAB_LABELS[tab]);
    }
    for (const route of routes) expect(skill, route).toContain(`\`${route}\``);
    expect(namedRoutes(skill).filter((route) => !routes.includes(route))).toEqual([]);
  });

  it("is a child of the Admin router, under three hundred characters of description", () => {
    expect(skill).toMatch(/^name: ui-connections$/m);
    expect(skill).toMatch(/^parent: ui-admin$/m);
    const description = /^description: "(.*)"$/m.exec(skill)?.[1] ?? "";
    expect(description).toContain(CONNECTIONS_BASE_PATH);
    expect(description.length).toBeLessThan(300);
  });

  it("says where things are, and names the platform skill that holds what an agent can do", () => {
    // Lane 04's `agent-sharing` sends an agent here for the page, and this skill
    // sends it back for the doing. Either half alone leaves an agent that knows
    // the tool and not the tab, or the tab and not the tool.
    expect(skill).toContain("the `agent-sharing` skill");
    expect(readFileSync("../runtime/assets/skills/agent-sharing/SKILL.md", "utf8")).toContain("ui-assistant-sitemap");
    for (const definition of CONNECTIONS_ASSIST_DEFS) expect(definition.context).toContain("agent-sharing");
  });

  it("promises no public address that answers, until the endpoint ships", () => {
    // ONE LINE TO CHANGE when the open route lands: delete the sentence this
    // finds, and this case with it.
    expect(skill).toMatch(/the public endpoint that answers at it ships separately/);
  });

  it.each([
    ["the sitemap", SITEMAP],
    ["the Admin router", ADMIN_ROUTER],
    ["the Admin page directory", ADMIN_PAGES],
  ])("%s sends an agent to real tab addresses", (_name, file) => {
    const text = readFileSync(file, "utf8");
    const named = namedRoutes(text);
    expect(named).toEqual(expect.arrayContaining(routes));
    expect(named.filter((route) => !routes.includes(route))).toEqual([]);
  });

  it.each([
    ["the sitemap", SITEMAP],
    ["the Admin router", ADMIN_ROUTER],
  ])("%s names the skill for the page", (_name, file) => {
    expect(readFileSync(file, "utf8")).toContain("`ui-connections`");
  });
});
