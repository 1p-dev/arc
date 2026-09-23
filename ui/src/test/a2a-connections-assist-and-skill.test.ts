import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { CONNECTIONS_ASSIST_DEFS, connectionsAssistDefinitionId } from "@/components/connections/assist";
import {
  CONNECTIONS_BASE_PATH,
  CONNECTIONS_DEFAULT_TAB,
  CONNECTIONS_PAGE_LABEL,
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
 * addresses live in `components/connections/tabs.ts`, and the `ui-agent-sharing`
 * skill, the sitemap and the two Admin directories say them again in prose for
 * an agent that cannot read the source. A tab renamed or re-addressed on the
 * page would otherwise leave every assistant sending people to an address that
 * falls back to the first tab, which looks like it worked.
 *
 * The files are read from the repository, relative to `ui/`, which is where
 * vitest runs.
 */
const SKILL = "../runtime/assets/skill-data/ui-agent-sharing/SKILL.md";
const SITEMAP = "../runtime/assets/skills/ui-assistant-sitemap/SKILL.md";
const ADMIN_ROUTER = "../runtime/assets/skill-data/ui-admin/SKILL.md";
const ADMIN_PAGES = "../runtime/assets/skills/admin-ui-pages/SKILL.md";

const routes = CONNECTIONS_TABS.map((tab) =>
  tabRoutePath(CONNECTIONS_BASE_PATH, CONNECTIONS_DEFAULT_TAB, tab, CONNECTIONS_TAB_SLUGS),
);

/** Every address under the page that a piece of prose names, in backticks. */
function namedRoutes(text: string): string[] {
  return [...text.matchAll(/`(\/admin\/agent-sharing[^`\s]*)`/g)].map((match) => match[1]!);
}

describe("the Connections page's assist definitions", () => {
  it("has one valid definition for every tab, each naming the page skill", () => {
    const ids = CONNECTIONS_TABS.map(connectionsAssistDefinitionId);
    expect(new Set(ids).size).toBe(CONNECTIONS_TABS.length);
    for (const id of ids) {
      const definition = CONNECTIONS_ASSIST_DEFS.find((entry) => entry.id === id);
      expect(definition, id).toBeDefined();
      expect(siteAssistDefinitionSchema.safeParse(definition).success, id).toBe(true);
      expect(definition?.skills).toEqual(["ui-agent-sharing"]);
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

describe("the ui-agent-sharing skill and the directories that lead to it", () => {
  const skill = readFileSync(SKILL, "utf8");

  it("names the page, every tab by its label and its real address, and no address that is not one", () => {
    expect(skill).toContain(`# ${CONNECTIONS_PAGE_LABEL} (${CONNECTIONS_BASE_PATH})`);
    for (const tab of CONNECTIONS_TABS) {
      expect(skill, CONNECTIONS_TAB_LABELS[tab]).toContain(CONNECTIONS_TAB_LABELS[tab]);
    }
    for (const route of routes) expect(skill, route).toContain(`\`${route}\``);
    expect(namedRoutes(skill).filter((route) => !routes.includes(route))).toEqual([]);
  });

  it("is a child of the Admin router, under three hundred characters of description", () => {
    expect(skill).toMatch(/^name: ui-agent-sharing$/m);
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
    expect(readFileSync(file, "utf8")).toContain("`ui-agent-sharing`");
  });
});

describe("the runtime's copy of the page's addresses", () => {
  // The runtime cannot import across the wire, so `a2a/contract.ts` carries a
  // pinned copy of each tab's path and label, and everything the runtime says
  // about "where to go" is built from that copy: the tool's answers, the
  // refusal, the pairing notices. This is the pin. A tab renamed or
  // re-addressed on the page turns it red before an agent sends anybody to an
  // address that falls back to the first tab, which looks like it worked.
  const contract = readFileSync("../runtime/src/a2a/contract.ts", "utf8");

  function objectLiteral(name: string): Record<string, string> {
    const body = new RegExp(`export const ${name}[^=]*= \\{([\\s\\S]*?)\\n\\}`).exec(contract)?.[1] ?? "";
    return Object.fromEntries([...body.matchAll(/^\s*(\w+): "([^"]*)",$/gm)].map((match) => [match[1]!, match[2]!]));
  }

  it("has every tab at the path the page serves it at", () => {
    const paths = objectLiteral("A2A_CONNECTIONS_PATHS");
    expect(Object.keys(paths).sort()).toEqual([...CONNECTIONS_TABS].sort());
    for (const tab of CONNECTIONS_TABS) {
      expect(paths[tab], tab).toBe(
        tabRoutePath(CONNECTIONS_BASE_PATH, CONNECTIONS_DEFAULT_TAB, tab, CONNECTIONS_TAB_SLUGS),
      );
    }
  });

  it("calls every tab what the page calls it", () => {
    expect(objectLiteral("A2A_CONNECTIONS_TAB_LABELS")).toEqual({ ...CONNECTIONS_TAB_LABELS });
  });

  it("calls the page what the page calls itself", () => {
    // Every "go to Agent Sharing > Requests" the runtime says is built from this
    // copy. The page was renamed from Connections once (2026-09-23); a second
    // rename on one side only would send people to a page that is not there.
    expect(/export const A2A_CONNECTIONS_PAGE_LABEL = "([^"]*)";/.exec(contract)?.[1]).toBe(CONNECTIONS_PAGE_LABEL);
  });

  it.each([
    ["the connections tool", "../runtime/src/agents/tools/a2a-connections.ts"],
    ["the pairing notices", "../runtime/src/a2a/pairing/notices.ts"],
    ["the gateway's a2a methods", "../runtime/src/gateway/server-methods/a2a.ts"],
  ])("%s spells no address of the page by hand", (_name, file) => {
    // Built from the contract's copy or not said at all: a literal here is a
    // third copy that nothing pins.
    expect(readFileSync(file, "utf8")).not.toMatch(/["'`(]\/admin\/agent-sharing/);
  });

  it("the agent-sharing skill names only addresses that are tabs", () => {
    const named = namedRoutes(readFileSync("../runtime/assets/skills/agent-sharing/SKILL.md", "utf8"));
    expect(named).toContain("/admin/agent-sharing/requests");
    expect(named.filter((route) => !routes.includes(route))).toEqual([]);
  });
});
