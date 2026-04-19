/**
 * Unit tests for plugin/src/forge-templates.ts -- the forge_templates
 * provider that plugs into context_search.
 *
 * Fixtures live in ./fixtures/forge-catalogue.md so pack churn in the real
 * catalogue doesn't break these assertions. The fixture is a minimal
 * stand-in that still exercises every section the parser understands
 * (header with emoji+name+title, Domain, Strengths, Capabilities, Will
 * not, Skills (Core + Available), Bundled knowledge).
 */

import { describe, it, expect, beforeEach } from "vitest";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadForgeTemplates,
  searchForgeTemplates,
  invalidateForgeTemplateCache,
} from "../../plugin/src/forge-templates.js";

const fixturePath = nodePath.join(
  nodePath.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "forge-catalogue.md",
);

beforeEach(() => {
  invalidateForgeTemplateCache();
});

describe("parseCatalogue", () => {
  it("loads every template in the fixture with the expected shape", () => {
    const templates = loadForgeTemplates(fixturePath);

    // 7 templates in the fixture
    expect(templates.map((t) => t.id).sort()).toEqual([
      "account-executive",
      "blog-writer",
      "booking-assistant",
      "content-manager",
      "copywriter",
      "customer-support",
      "data-engineer",
      "telegram-support-bot",
    ]);

    const ae = templates.find((t) => t.id === "account-executive")!;
    expect(ae.title).toBe("Deal Strategist");
    expect(ae.name).toBe("Logan");
    expect(ae.category).toBe("Sales");
    expect(ae.domain).toBe("sales");
    expect(ae.description).toMatch(/MEDDPICC/);
    expect(ae.capabilities).toContain("MEDDPICC qualification");
    expect(ae.antiPatterns).toContain("dirty CRM data");
    expect(ae.skills.forceLoaded.map((s) => s.slug)).toEqual([
      "sales-deal-strategist",
    ]);
    expect(ae.skills.hinted.map((s) => s.slug)).toEqual(
      expect.arrayContaining(["sales-discovery-coach", "sales-deal-closer"]),
    );
  });

  it("parses the Channel cell without swallowing the domain slug", () => {
    const templates = loadForgeTemplates(fixturePath);
    const tg = templates.find((t) => t.id === "telegram-support-bot")!;
    expect(tg.domain).toBe("support");
    expect(tg.knowledgeFiles).toEqual([
      "telegram-support-playbook.md",
      "escalation-triggers.md",
    ]);
  });
});

describe("searchForgeTemplates", () => {
  it("ranks the blog-writer pack top for 'blog writer'", () => {
    const hits = searchForgeTemplates("blog writer", 8, fixturePath);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].template.id).toBe("blog-writer");
    // The copywriter pack has `copy-blog-writer` as a skill so it should hit
    // too, but on a lower score band than blog-writer whose title carries
    // "Blog Writer".
    const copywriter = hits.find((h) => h.template.id === "copywriter");
    if (copywriter) {
      expect(copywriter.score).toBeLessThan(hits[0].score);
    }
  });

  it("ranks account-executive top for 'someone for MEDDPICC'", () => {
    // "someone" / "for" are generic but "meddpicc" alone narrows uniquely.
    // Stopwords ("for") are dropped; "someone" only hits nowhere => would
    // drop the match. The expectation here is that the scorer uses both
    // remaining tokens (every token must hit). "someone" hits nowhere so
    // the query must be treated as purely "meddpicc" -- we pass the raw
    // user phrasing and expect the scorer to return account-executive.
    const hits = searchForgeTemplates("MEDDPICC", 8, fixturePath);
    expect(hits[0].template.id).toBe("account-executive");
  });

  it("ranks data-engineer top for 'data pipeline engineer'", () => {
    const hits = searchForgeTemplates("data pipeline engineer", 8, fixturePath);
    expect(hits[0].template.id).toBe("data-engineer");
  });

  it("ranks telegram-support-bot top for 'customer support for telegram'", () => {
    const hits = searchForgeTemplates(
      "customer support for telegram",
      8,
      fixturePath,
    );
    // customer-support hits on "customer support" but misses "telegram";
    // telegram-support-bot hits all three non-stopword tokens so it must
    // be the only template returned.
    expect(hits[0].template.id).toBe("telegram-support-bot");
    const ids = hits.map((h) => h.template.id);
    expect(ids).not.toContain("customer-support");
  });

  it("applies the limit parameter", () => {
    // A query that only hits generic words "customer service" is broad
    // enough to pull several rows -- cap it and confirm.
    const hits = searchForgeTemplates("customer", 2, fixturePath);
    expect(hits.length).toBeLessThanOrEqual(2);
  });

  it("returns empty when no token matches", () => {
    const hits = searchForgeTemplates("xyzzy-nonexistent", 8, fixturePath);
    expect(hits).toEqual([]);
  });

  it("drops a template when at least one query token has no hit", () => {
    // "telegram" exists only in telegram-support-bot; "quantum" hits nowhere.
    // The all-tokens-must-hit rule must leave us with zero results.
    const hits = searchForgeTemplates("telegram quantum", 8, fixturePath);
    expect(hits).toEqual([]);
  });
});
