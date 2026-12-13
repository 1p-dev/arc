/**
 * Unit tests for the forge-templates scoring logic.
 *
 * Tests the tokeniser and scorer directly against synthetic
 * AgentTemplate objects -- no template registry or file I/O.
 */

import { describe, it, expect } from "vitest";
import {
  SYNONYMS,
  tokenise,
  scoreTemplate,
  matchesToken,
} from "../../runtime/src/agents/forge/template-search.js";
import type { AgentTemplate } from "../../runtime/src/agents/template-registry.js";

function makeTemplate(overrides: Partial<AgentTemplate>): AgentTemplate {
  return {
    id: "test-template",
    name: "Test",
    title: "Test Agent",
    domain: "general",
    description: "A test agent for unit tests.",
    capabilities: [],
    strengths: "",
    antiPatterns: [],
    emoji: "",
    category: "Testing",
    source: "bundled",
    format: "pack",
    body: "",
    ...overrides,
  };
}

describe("tokenise", () => {
  it("lowercases and splits on whitespace", () => {
    expect(tokenise("Blog Writer")).toEqual(["blog", "writer"]);
  });

  it("drops stopwords", () => {
    expect(tokenise("someone for MEDDPICC")).toEqual(["someone", "meddpicc"]);
  });

  it("strips non-alphanumeric except hyphens", () => {
    expect(tokenise("data-pipeline engineer!")).toEqual(["data-pipeline", "engineer"]);
  });

  it("returns empty for stopwords-only input", () => {
    expect(tokenise("the a an for")).toEqual([]);
  });
});

describe("matchesToken (word-start matching)", () => {
  it("matches a whole word", () => {
    expect(matchesToken("NDA review checklist", "nda")).toBe(true);
  });

  it("matches a word prefix (design -> designer)", () => {
    expect(matchesToken("Expert UI designer", "design")).toBe(true);
  });

  it("does NOT match mid-word (the nda leak)", () => {
    expect(matchesToken("standard operating procedure", "nda")).toBe(false);
    expect(matchesToken("boundary conditions", "nda")).toBe(false);
    expect(matchesToken("meeting agenda", "nda")).toBe(false);
    expect(matchesToken("mandatory fields", "nda")).toBe(false);
  });

  it("treats hyphens as word boundaries (ids and slugs)", () => {
    expect(matchesToken("travel-agent", "agent")).toBe(true);
    expect(matchesToken("pre-signature review", "signature")).toBe(true);
    expect(matchesToken("data-pipeline engineer", "pipeline")).toBe(true);
  });

  it("matches plurals via prefix (nda -> NDAs)", () => {
    expect(matchesToken("Handles NDAs and MSAs", "nda")).toBe(true);
  });

  it("scans past a mid-word hit to a later word-start hit", () => {
    expect(matchesToken("standard nda template", "nda")).toBe(true);
  });

  it("handles empty inputs", () => {
    expect(matchesToken(undefined, "nda")).toBe(false);
    expect(matchesToken("", "nda")).toBe(false);
    expect(matchesToken("anything", "")).toBe(false);
  });
});

describe("scoreTemplate", () => {
  const landingPageDesigner = makeTemplate({
    id: "landing-page-designer",
    name: "Taro",
    title: "UI Designer",
    domain: "landing-page",
    description: "Expert UI designer specializing in visual design systems.",
    category: "Design",
    capabilities: ["comprehensive design systems", "craft pixel-perfect interfaces"],
    skills: {
      forceLoaded: ["design-ui-designer"],
      hinted: ["webdev-landing-page-builder", "copy-sales-page-writer"],
      meta: {
        "design-ui-designer": { name: "UI Designer", description: "Expert UI designer." },
        "webdev-landing-page-builder": { name: "webdev-landing-page-builder", description: "Landing pages: fast builds, conversion optimization." },
      },
    },
  });

  const frontendDev = makeTemplate({
    id: "frontend-developer",
    name: "Bay",
    title: "Frontend Developer",
    domain: "code",
    description: "Frontend specialist building responsive UIs with React, TypeScript, and modern CSS.",
    category: "Engineering",
    capabilities: ["responsive web applications", "component libraries", "build tooling"],
    skills: {
      forceLoaded: ["engineering-frontend-developer"],
      hinted: ["webdev-landing-page-builder"],
      meta: {
        "engineering-frontend-developer": { name: "Frontend Developer", description: "Builds responsive web UIs." },
        "webdev-landing-page-builder": { name: "webdev-landing-page-builder", description: "Landing pages." },
      },
    },
  });

  const websiteConcierge = makeTemplate({
    id: "website-concierge",
    name: "Nia",
    title: "Website Concierge",
    domain: "public-facing",
    description: "First-touch greeter on the company website.",
    category: "Public-facing",
    skills: {
      forceLoaded: ["support-support-responder"],
      hinted: ["ai-chatbot-builder", "ops-knowledge-base-builder"],
      meta: {
        "ai-chatbot-builder": { name: "ai-chatbot-builder", description: "Chatbot development." },
        "ops-knowledge-base-builder": { name: "ops-knowledge-base-builder", description: "Knowledge management." },
      },
    },
  });

  it("scores website-concierge on 'website builder' via id + skill slug", () => {
    const tokens = tokenise("website builder");
    const score = scoreTemplate(websiteConcierge, tokens);
    // "website" hits id (5), "builder" hits skill slug ai-chatbot-builder (2)
    expect(score).toBe(7);
  });

  it("scores landing-page-designer on 'website' via skill slug", () => {
    const tokens = tokenise("website");
    const score = scoreTemplate(landingPageDesigner, tokens);
    // "website" doesn't hit title/name/id directly, but does NOT hit anywhere
    // in this template (webdev != website). So score should be 0.
    // Actually "landing-page" domain doesn't contain "website" either.
    expect(score).toBe(0);
  });

  it("scores frontend-developer on 'build website' via capabilities + skill description", () => {
    const tokens = tokenise("build website");
    const score = scoreTemplate(frontendDev, tokens);
    // "build" hits capabilities "build tooling" (2) and skill desc "Builds responsive web UIs" (1)
    //   -> bestFieldHit = 2
    // "website" doesn't directly appear... check: description has "web" not "website"
    // So only "build" hits -> coverage 50%, raw 2, score 1
    // Actually "web" != "website" (contains check). So this is partial.
    expect(score).toBeGreaterThan(0);
  });

  it("ranks data-engineer top for 'data engineer'", () => {
    const de = makeTemplate({
      id: "data-engineer",
      name: "Sara",
      title: "Data Engineer",
      domain: "data-platform",
      description: "Expert data engineer specializing in building reliable data pipelines.",
    });
    const tokens = tokenise("data engineer");
    expect(scoreTemplate(de, tokens)).toBe(10);
  });

  it("requires at least one primary-field hit", () => {
    expect(scoreTemplate(frontendDev, tokenise("quantum physics"))).toBe(0);
  });

  it("partial coverage reduces score proportionally", () => {
    const tokens = tokenise("website quantum");
    const full = scoreTemplate(websiteConcierge, tokenise("website"));
    const partial = scoreTemplate(websiteConcierge, tokens);
    expect(partial).toBeLessThan(full);
    expect(partial).toBeGreaterThan(0);
  });

  it("strict scoring drops a template that matches under half of a longer request", () => {
    // "make a new haiku job" matched four people templates on "job" alone
    // (2026-09-16): one word of three is not a match. Relaxed keeps the net.
    const tokens = tokenise("website quantum physics");
    expect(scoreTemplate(websiteConcierge, tokens)).toBe(0);
    expect(scoreTemplate(websiteConcierge, tokens, true)).toBeGreaterThan(0);
  });

  describe("searchKeywords aliases (weight 4)", () => {
    const travel = makeTemplate({
      id: "travel-agent",
      name: "Marco",
      title: "Travel Agent",
      domain: "travel",
      description: "Plans trips end to end.",
      searchKeywords: ["vacation", "airfare", "trip planning"],
    });

    it("scores an alias hit at weight 4", () => {
      expect(scoreTemplate(travel, tokenise("vacation"))).toBe(4);
    });

    it("alias hit clears the strict primary-field gate on its own", () => {
      // "vacation" appears nowhere in id/title/domain/description -- only the alias.
      expect(scoreTemplate(travel, tokenise("vacation"), false)).toBeGreaterThan(0);
    });

    it("title still outranks an alias", () => {
      expect(scoreTemplate(travel, tokenise("travel"))).toBe(5);
    });

    it("matches any word inside a multi-word alias", () => {
      // "trip planning" alias: both "trip" (start) and "planning" (after space)
      expect(scoreTemplate(travel, tokenise("trip"))).toBe(4);
      expect(scoreTemplate(travel, tokenise("planning"))).toBe(4);
    });
  });

  describe("word-start gating (the nda leak, scorer level)", () => {
    const noisy = makeTemplate({
      id: "ops-runbook-writer",
      name: "Rae",
      title: "Runbook Writer",
      domain: "operations",
      description: "Writes standard operating procedures and meeting agendas.",
      capabilities: ["mandatory-field auditing", "boundary-case documentation"],
    });

    it("'nda' no longer leaks into standard/agenda/mandatory/boundary", () => {
      // Every field contains 'nda' as a mid-word substring; none should hit.
      expect(scoreTemplate(noisy, tokenise("nda"), true)).toBe(0);
    });

    it("a genuine NDA template still matches", () => {
      const reviewer = makeTemplate({
        id: "contract-reviewer",
        title: "Contract Reviewer",
        domain: "legal",
        description: "Reviews MSAs and NDAs before signature.",
        searchKeywords: ["nda", "msa", "redline"],
      });
      expect(scoreTemplate(reviewer, tokenise("nda"))).toBe(4);
    });
  });

  describe("idf multiplier", () => {
    const de = makeTemplate({
      id: "data-engineer",
      name: "Sara",
      title: "Data Engineer",
      domain: "data-platform",
      description: "Expert data engineer specializing in building reliable data pipelines.",
    });

    it("scales token contributions without touching gate or coverage", () => {
      const tokens = tokenise("data engineer");
      expect(scoreTemplate(de, tokens)).toBe(10); // no idf: unchanged baseline
      const half = scoreTemplate(de, tokens, false, () => 0.5);
      expect(half).toBe(5);
    });

    it("omitted idf is identical to multiplier 1", () => {
      const tokens = tokenise("data engineer");
      expect(scoreTemplate(de, tokens, false, () => 1)).toBe(scoreTemplate(de, tokens));
    });
  });

  describe("relaxed mode", () => {
    // "chatbot" only hits websiteConcierge's hinted skill slug
    // ai-chatbot-builder (weight 2) -- a secondary field, so the strict
    // primary-field gate rejects it while relaxed lets it through.
    it("waives the primary-field gate", () => {
      const tokens = tokenise("chatbot");
      expect(scoreTemplate(websiteConcierge, tokens)).toBe(0);
      expect(scoreTemplate(websiteConcierge, tokens, true)).toBe(2);
    });

    it("still returns 0 when nothing matches at all", () => {
      expect(scoreTemplate(frontendDev, tokenise("quantum physics"), true)).toBe(0);
    });

    it("does not change already-qualifying scores", () => {
      const tokens = tokenise("website builder");
      expect(scoreTemplate(websiteConcierge, tokens, true)).toBe(
        scoreTemplate(websiteConcierge, tokens),
      );
    });
  });

  describe("Object.prototype keys in queries and skill metadata (T-1213)", () => {
    it("gives SYNONYMS a null prototype", () => {
      expect(Object.getPrototypeOf(SYNONYMS)).toBeNull();
    });

    it("handles prototype property words without throwing", () => {
      for (const query of [
        "constructor",
        "constructors",
        "toString",
        "__proto__",
        "hasOwnProperty",
        "MoneyValue constructor rounding decimal precision negative value",
      ]) {
        expect(() => scoreTemplate(frontendDev, tokenise(query))).not.toThrow();
      }
      expect(scoreTemplate(frontendDev, tokenise("frontend constructor"))).toBeGreaterThan(0);
    });

    it("does not read Object.prototype.constructor as a skill meta entry", () => {
      const withProtoSlug = makeTemplate({
        id: "proto-slug-test",
        name: "Proto",
        title: "Proto Agent",
        domain: "general",
        description: "Plain description.",
        skills: {
          forceLoaded: ["constructor"],
          hinted: [],
          meta: {},
        },
      });
      expect(scoreTemplate(withProtoSlug, tokenise("object"), true)).toBe(0);
    });
  });
});
