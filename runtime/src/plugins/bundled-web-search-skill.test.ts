import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { curatedDefaultFor } from "../catalog/curated-models.js";
import { BUNDLED_WEB_SEARCH_PLUGIN_IDS } from "./bundled-web-search-ids.js";

/**
 * The ui-models skill tells an agent which search providers the Agent Models >
 * Web Search tab knows and which of them is a row there. The prose is written
 * by hand, so the registry checks it: a search provider added or removed, or
 * one given a web-search model in the bundled catalogue, fails here until the
 * skill says so. The skill once promised a Grok row the registry never had.
 * The skill also says a search provider runs on its provider's connection and
 * never needs a search key of its own (plan one-provider-connection, phase 4).
 */

const skill = readFileSync(new URL("../../assets/skill-data/ui-models/SKILL.md", import.meta.url), "utf8");
const webSearchLine =
  skill.split("\n").find((line) => line.trimStart().startsWith("- `/admin/routing/other/web-search`")) ?? "";

/** How the skill names each bundled search plugin. */
const SKILL_NAMES: Record<string, string> = {
  brave: "Brave",
  duckduckgo: "DuckDuckGo",
  exa: "Exa",
  firecrawl: "Firecrawl",
  google: "Gemini (Google Search)",
  moonshot: "Kimi",
  openrouter: "OpenRouter",
  perplexity: "Perplexity",
  tavily: "Tavily",
};

describe("the ui-models skill's Web Search tab", () => {
  it("lists every bundled search provider and no other", () => {
    const listed = /The search providers are ([^.]+?)\. /.exec(webSearchLine)?.[1];
    expect(listed, "the skill's list of search providers").toBeDefined();
    const names = listed!.split(/, | and /).map((name) => name.trim());
    const expected = BUNDLED_WEB_SEARCH_PLUGIN_IDS.map((id) => SKILL_NAMES[id] ?? `<no skill name for ${id}>`);
    expect(names.toSorted()).toEqual(expected.toSorted());
  });

  it("names as rows exactly the providers the catalogue gives a web-search model", () => {
    const runsModel = BUNDLED_WEB_SEARCH_PLUGIN_IDS.filter((id) => curatedDefaultFor(id, "web-search") !== undefined);
    expect(runsModel, "update the ui-models skill's Web Search rows, then this test").toEqual(["google", "openrouter"]);
    expect(webSearchLine).toContain("today that is Gemini with Google Search and Perplexity Sonar through OpenRouter");
  });

  it("says there is no xAI search provider while the registry has none", () => {
    expect(BUNDLED_WEB_SEARCH_PLUGIN_IDS as readonly string[]).not.toContain("xai");
    expect(webSearchLine).toContain("There is no xAI (Grok) search provider");
    expect(webSearchLine).not.toMatch(/runs a model[^.]*Grok/);
  });

  it("says search runs on the provider's connection, never on a search key of its own", () => {
    expect(webSearchLine).toContain("There is no search key");
    expect(webSearchLine).toContain("runs on the connection of the provider behind it");
    expect(webSearchLine).not.toMatch(/its own (search )?key|needs its own/);
  });
});
