/**
 * Eyeball-demo test: runs searchForgeTemplates against the real shipped
 * CATALOGUE.md (not the fixture) so we can confirm ranking looks sensible
 * for the two sample queries the feature spec calls out.
 *
 * Not part of the regression assertions -- just prints the top rows via
 * console.info and asserts only that something came back. Pack churn
 * shouldn't break this.
 */

import { describe, it, expect } from "vitest";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import {
  searchForgeTemplates,
  invalidateForgeTemplateCache,
} from "../../plugin/src/forge-templates.js";

const realCatalogue = nodePath.join(
  nodePath.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "plugin",
  "skills-agent",
  "main",
  "forge",
  "CATALOGUE.md",
);

function showHits(query: string): void {
  invalidateForgeTemplateCache();
  const hits = searchForgeTemplates(query, 5, realCatalogue);
  console.info(`\nquery: ${query}`);
  for (const h of hits) {
    const t = h.template;
    const name = t.name ? `${t.name}, ${t.title}` : t.title;
    console.info(`  [${h.score}] ${t.id} -- ${name} (${t.category.toLowerCase()})`);
  }
}

describe("forge-templates real catalogue", () => {
  it("returns something for 'blog writer'", () => {
    showHits("blog writer");
    invalidateForgeTemplateCache();
    const hits = searchForgeTemplates("blog writer", 5, realCatalogue);
    expect(hits.length).toBeGreaterThan(0);
  });

  it("returns something for 'data engineer'", () => {
    showHits("data engineer");
    invalidateForgeTemplateCache();
    const hits = searchForgeTemplates("data engineer", 5, realCatalogue);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].template.id).toBe("data-engineer");
  });

  it("returns website-related templates for 'website builder'", () => {
    showHits("website builder");
    invalidateForgeTemplateCache();
    const hits = searchForgeTemplates("website builder", 8, realCatalogue);
    expect(hits.length).toBeGreaterThan(0);
    const ids = hits.map((h) => h.template.id);
    expect(ids).toContain("website-concierge");
  });
});
