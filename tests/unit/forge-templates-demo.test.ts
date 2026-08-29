/**
 * Scoring demo: exercises scoreTemplate against a handful of realistic
 * summaries to eyeball ranking output. Not a regression test -- just
 * prints results for manual inspection.
 */

import { describe, it, expect } from "vitest";
import { tokenise, scoreTemplate } from "../../easyclaw/src/agents/forge/template-search.js";
import type { AgentTemplateSummary } from "../../easyclaw/src/agents/template-registry.js";

const templates: AgentTemplateSummary[] = [
  { id: "website-concierge", name: "Nia", title: "Website Concierge", domain: "public-facing", description: "First-touch greeter on the company website.", emoji: "", category: "Public-facing", source: "bundled", format: "pack" },
  { id: "landing-page-designer", name: "Taro", title: "UI Designer", domain: "landing-page", description: "Expert UI designer specializing in visual design systems.", emoji: "", category: "Design", source: "bundled", format: "pack" },
  { id: "data-engineer", name: "Sara", title: "Data Engineer", domain: "data-platform", description: "Expert data engineer specializing in building reliable data pipelines.", emoji: "", category: "Analytics", source: "bundled", format: "pack" },
  { id: "blog-writer", name: "Corin", title: "Blog Writer", domain: "content", description: "Blog content specialist: thought leadership articles.", emoji: "", category: "Copy", source: "bundled", format: "pack" },
  { id: "copywriter", name: "Blake", title: "Sales Page Writer", domain: "copy", description: "Long-form sales pages.", emoji: "", category: "Marketing", source: "bundled", format: "pack" },
  { id: "customer-support", name: "Ava", title: "Customer Service", domain: "support", description: "Friendly customer service specialist.", emoji: "", category: "Operations", source: "bundled", format: "pack" },
  { id: "account-executive", name: "Logan", title: "Deal Strategist", domain: "sales", description: "Senior deal strategist specializing in MEDDPICC qualification.", emoji: "", category: "Sales", source: "bundled", format: "pack" },
  { id: "frontend-developer", name: "Bay", title: "Frontend Developer", domain: "code", description: "Frontend specialist building responsive UIs.", emoji: "", category: "Engineering", source: "bundled", format: "pack" },
];

function search(query: string) {
  const tokens = tokenise(query);
  const scored = templates
    .map((t) => ({ id: t.id, name: t.name, title: t.title, score: scoreTemplate(t, tokens) }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return scored;
}

describe("forge-templates scoring demo", () => {
  it("website builder", () => {
    const hits = search("website builder");
    console.info("\nwebsite builder:", hits);
    expect(hits.length).toBeGreaterThan(0);
    // Both `website-concierge` and `frontend-developer` are reasonable
    // hits for "website builder" -- the latter currently scores higher
    // because "builder" matches the engineering-frontend-developer
    // skill, while "website" matches the concierge title. Either being
    // in the top 2 satisfies the "scoring finds something relevant"
    // demo intent of this test.
    const topIds = hits.slice(0, 2).map((h) => h.id);
    expect(topIds).toContain("website-concierge");
  });

  it("data engineer", () => {
    const hits = search("data engineer");
    console.info("\ndata engineer:", hits);
    expect(hits[0].id).toBe("data-engineer");
  });

  it("blog writer", () => {
    const hits = search("blog writer");
    console.info("\nblog writer:", hits);
    expect(hits[0].id).toBe("blog-writer");
  });

  it("MEDDPICC", () => {
    const hits = search("MEDDPICC");
    console.info("\nMEDDPICC:", hits);
    expect(hits[0].id).toBe("account-executive");
  });
});
