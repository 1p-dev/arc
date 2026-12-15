/**
 * Unit tests for the context_search `agents` provider scorer.
 *
 * Tests scoreAgent directly against synthetic AgentProfile objects --
 * no registry, no runtime. Mirrors forge-templates.test.ts: the two
 * routing scorers share the word-start matcher and the weight tiers
 * (name/id 5, searchKeywords 4, description/strengths/domain 3,
 * capabilities 2), so their gating must behave identically.
 */

import { describe, it, expect } from "vitest";
import { SYNONYMS, scoreAgent, tokenise } from "../../runtime/src/agents/forge/template-search.js";
import type { AgentProfile } from "../../runtime/src/agents/registry/builtin-profiles.js";

const NO_SYNONYMS: Record<string, string[]> = {};

function makeProfile(overrides: Partial<AgentProfile>): AgentProfile {
  return {
    agentId: "test-agent",
    name: "Test",
    domain: "general",
    role: "worker",
    capabilities: [],
    strengths: "",
    antiPatterns: [],
    ...overrides,
  };
}

describe("scoreAgent", () => {
  const dina = makeProfile({
    agentId: "dina",
    name: "Dina",
    domain: "legal",
    strengths: "Pre-signature contract review for SaaS agreements.",
    capabilities: ["contract-review"],
    searchKeywords: ["msa", "nda", "redline", "signature review"],
  });

  it("scores a name hit at weight 5 with the 1.5x live-agent boost", () => {
    expect(scoreAgent(dina, tokenise("dina"), NO_SYNONYMS)).toBe(7.5);
  });

  it("scores a searchKeywords alias at weight 4 and clears the primary gate", () => {
    // "nda" appears in the profile ONLY as an alias.
    expect(scoreAgent(dina, tokenise("nda"), NO_SYNONYMS)).toBe(6);
  });

  it("matches any word inside a multi-word alias", () => {
    expect(scoreAgent(dina, tokenise("redline"), NO_SYNONYMS)).toBe(6);
  });

  it("'nda' does not leak into standard/agenda/boundary prose", () => {
    const noisy = makeProfile({
      agentId: "ops-bot",
      name: "Rae",
      strengths: "Maintains standard operating procedures and meeting agendas.",
      capabilities: ["mandatory-field auditing", "boundary-case documentation"],
    });
    expect(scoreAgent(noisy, tokenise("nda"), NO_SYNONYMS)).toBe(0);
  });

  it("word-prefix still matches (sign -> signature review alias)", () => {
    expect(scoreAgent(dina, tokenise("sign"), NO_SYNONYMS)).toBe(6);
  });

  it("a capabilities-only hit (weight 2) fails the primary gate", () => {
    const p = makeProfile({
      agentId: "helper",
      name: "Hex",
      strengths: "General assistant.",
      capabilities: ["chatbot-tuning"],
    });
    expect(scoreAgent(p, tokenise("chatbot"), NO_SYNONYMS)).toBe(0);
  });

  it("partial coverage reduces the score proportionally", () => {
    const full = scoreAgent(dina, tokenise("nda"), NO_SYNONYMS);
    const partial = scoreAgent(dina, tokenise("nda quantum"), NO_SYNONYMS);
    expect(partial).toBeLessThan(full);
    expect(partial).toBeGreaterThan(0);
  });

  it("profiles without searchKeywords still match on strengths (weight 3)", () => {
    const bare = makeProfile({
      agentId: "clara",
      name: "Clara",
      strengths: "Contract negotiation support.",
    });
    expect(scoreAgent(bare, tokenise("contract"), NO_SYNONYMS)).toBe(4.5);
  });

  it("ignores Object.prototype keys with both SYNONYMS and plain-object tables (T-1213)", () => {
    const queries = [
      "constructor",
      "constructors",
      "toString",
      "__proto__",
      "hasOwnProperty",
      "MoneyValue round decimal precision negative value constructor",
    ];
    for (const table of [SYNONYMS, NO_SYNONYMS]) {
      for (const query of queries) {
        expect(() => scoreAgent(dina, tokenise(query), table)).not.toThrow();
      }
      expect(scoreAgent(dina, tokenise("contract constructor"), table)).toBeGreaterThan(0);
    }
  });
});
