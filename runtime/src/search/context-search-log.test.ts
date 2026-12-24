import { describe, expect, it } from "vitest";
import type { Candidate } from "./context-search-candidates.js";
import { searchFailureCodes, searchLogLine } from "./context-search-log.js";
import { buildRankedSearchLog } from "./context-search-rankers.js";

function candidate(kind: Candidate["kind"], id: string, source: string): Candidate {
  return { kind, id, label: id, text: id, source, sources: [source], budgetSource: source };
}

const ranked = (n: number, entry: Candidate, probability: number) => ({
  key: `c0${n}`,
  candidate: entry,
  probability,
});

describe("the log line of a ranked search", () => {
  it("counts each kind's candidates, those shown and those dropped with why, and names none of them", () => {
    const line = searchLogLine(
      buildRankedSearchLog({
        outcome: "ranked",
        ranker: { kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "judgement" },
        latencyMs: 612.4,
        inputTokens: 7300,
        outputTokens: 40,
        shown: [ranked(1, candidate("file", "/home/someone/wedding-plan.md:1-9", "fts5"), 0.94)],
        notShown: [
          ranked(2, candidate("file", "/home/someone/guest-list.md", "fold:notes"), 0.2),
          { ...ranked(3, candidate("commit", "[abc123] fix: the seating plan", "fold:notes"), 0.9), capped: "kind" },
        ],
        unanswered: [{ key: "c04", candidate: candidate("chat", "agent:main:aa:seating@12", "fts5") }],
        overBudget: [candidate("tool", "seating_tool", "tools")],
        unjudgeable: [{ kind: "file", id: "ws:ws-1 seating.md", source: "fts5" }],
        invented: ["the seating plan"],
      }),
    );
    expect(line).toEqual({
      outcome: "ranked",
      ranker: "judgement",
      step: "judgement",
      provider: "typesafe",
      model: "jev-1.13.0",
      latencyMs: 612,
      inputTokens: 7300,
      outputTokens: 40,
      thresholds: { upper: 0.7, lower: 0.5, floor: 0.2, floorRows: 3 },
      kinds: {
        file: { found: 3, shown: 1, notShown: { "not-chosen": 1, unjudgeable: 1 } },
        commit: { found: 1, shown: 0, notShown: { "kind-cap": 1 } },
        chat: { found: 1, shown: 0, notShown: { unanswered: 1 } },
        tool: { found: 1, shown: 0, notShown: { budget: 1 } },
      },
      sources: { fts5: 3, "fold:notes": 2, tools: 1 },
      invented: 1,
    });
    expect(JSON.stringify(line)).not.toMatch(/seating|wedding|guest/);
  });

  it("keeps why a ranker failed as a code, without the provider's or the model's own words", () => {
    const line = searchLogLine(
      buildRankedSearchLog({
        outcome: "failed",
        reason: 'OpenAI: Invalid input "where is the seating plan"',
        attempts: [
          { provider: "openai", model: "gpt-quick", level: "low", reason: "429 Too many requests: seating plan" },
        ],
        sentUnranked: [candidate("skill", "seating", "skills")],
      }),
    );
    expect(line).toEqual({
      outcome: "failed",
      reason: "other",
      attempts: [{ provider: "openai", model: "gpt-quick", level: "low", reason: "rate_limit" }],
      kinds: { skill: { found: 1, shown: 0, notShown: { unranked: 1 } } },
      sources: { skills: 1 },
    });
  });
});

describe("a search failure as the log gives it", () => {
  it.each([
    ["the ranker did not answer within 6 s", "timeout"],
    ["the ranker answered with nothing", "empty-answer"],
    ["the ranker model returned only reasoning", "only-reasoning"],
    ["the ranker's answer could not be read", "unreadable-answer"],
    ["the ranker's answer named none of the candidates", "named-no-candidate"],
    ["the decision model's account is out of credits", "billing"],
    ["the decision model's credentials were rejected", "auth"],
    ["could not reach TypeSafe: fetch failed", "unreachable"],
    ["no ranker is available: no judgement provider is connected and no chat model was found", "no-model"],
    ["TypeSafe: HTTP 418", "other (HTTP 418)"],
    ['OpenAI declined to answer "c01": this mentions Ada\'s wedding', "declined"],
  ])("%s -> %s", (reason, code) => {
    expect(searchFailureCodes(reason)).toBe(code);
  });

  it("keeps each different failure of a compound reason once", () => {
    expect(
      searchFailureCodes(
        "skills: the judge did not answer within 3 s; notes: the judge did not answer within 3 s; tools: Vendor: HTTP 503",
      ),
    ).toMatch(/^timeout, \w+ \(HTTP 503\)$/);
  });
});
