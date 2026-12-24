/**
 * The hydrated call's ask of the judge: the framing for an agent about to
 * work, the sizes, the split of a group into calls that fit Jev, and the
 * merge of the parts' scores back to the group's keys.
 */
import { describe, expect, it } from "vitest";
import type { NoulQuestion } from "../../canon/judgement-contract.js";
import { fitsJudgeBudget } from "../../judge/budget.js";
import type { Candidate, CandidateKind } from "../context-search-candidates.js";
import type { RankerRun } from "../context-search-ranked.js";
import {
  assignCandidateKeys,
  ACTION_NO,
  KIND_GUIDE,
  parseRankingScores,
  PASSING_MENTION,
  PREFER_NOTES_LINE,
  type KeyedCandidate,
} from "../context-search-rankers.js";
import {
  buildGroupRankingPrompt,
  buildHydratedJudgeRequest,
  buildHydratedQuestion,
  IN_HAND_NO,
  JUDGE_MAX_PARTS,
  JUDGE_PART_BYTES,
  mergePartRuns,
  planJudgeParts,
  SITUATION_POINTER,
  sizeWording,
  splitEvenly,
  toJudgePart,
} from "./judge.js";
import type { HydrateGroup } from "./plan.js";

const FAMILY = "typesafe";

function candidate(kind: CandidateKind, id: string, text: string, sizeBytes?: number): Candidate {
  return {
    kind,
    id,
    label: id,
    text,
    source: "test",
    sources: ["test"],
    budgetSource: "test",
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
  };
}

/** Keyed as `judgeGroups` keys a group: the group name before the key. */
function grouped(group: HydrateGroup, candidates: readonly Candidate[]): KeyedCandidate[] {
  return assignCandidateKeys(candidates).map(({ key, candidate: c }) => ({
    key: `${group}-${key}`,
    candidate: c,
  }));
}

function many(kind: CandidateKind, count: number, textChars: number): Candidate[] {
  return Array.from({ length: count }, (_, index) => candidate(kind, `${kind}-${index}`, "x".repeat(textChars)));
}

function bytesOf(keyed: readonly KeyedCandidate[]): number {
  return keyed.reduce(
    (sum, { candidate: c }) => sum + Buffer.byteLength(JSON.stringify(buildHydratedQuestion(c)), "utf8"),
    0,
  );
}

describe("the question is framed for an agent about to work", () => {
  const skill = candidate("skill", "telegram-connect", "telegram-connect: Connect a Telegram bot");

  it("names the three reader modes and asks for what the agent needs in hand", () => {
    const { instructions } = buildHydratedQuestion(skill);
    expect(instructions).toContain("about to do the work in `brief`");
    expect(instructions).toContain("preparing itself to do it");
    expect(instructions).toContain("answering the question in it");
    expect(instructions).toContain("Does the agent need this skill in hand for that?");
    expect(instructions).toContain(KIND_GUIDE.skill.whatItIs);
    expect(instructions).toContain("Search found this skill: telegram-connect: Connect a Telegram bot");
  });

  it("keeps the kind's criteria and adds that related is not enough", () => {
    const action = buildHydratedQuestion(skill).criteria;
    expect(action?.true).toContain(KIND_GUIDE.skill.yes);
    expect(action?.false).toContain(ACTION_NO);
    expect(action?.false).toContain(`Or ${IN_HAND_NO}.`);
    const knowledge = buildHydratedQuestion(candidate("memory", "n", "a note")).criteria;
    expect(knowledge?.true).toContain(KIND_GUIDE.memory.yes);
    expect(knowledge?.false).toContain(PASSING_MENTION);
    expect(knowledge?.false).toContain(`Or ${IN_HAND_NO}.`);
  });

  it("puts the brief in the state and one question per candidate", () => {
    const keyed = grouped("skills", [skill, candidate("skill", "other", "other: something else")]);
    const request = buildHydratedJudgeRequest("the brief", keyed);
    expect(request.state).toEqual({ brief: "the brief" });
    expect(Object.keys(request.questions)).toEqual(["skills-c01", "skills-c02"]);
    expect((request.questions["skills-c01"] as NoulQuestion).type).toBe("noul");
  });
});

describe("the situation goes beside the brief when the runtime gives one", () => {
  const keyed = grouped("other", [candidate("agent", "ops", "ops: runs deployments")]);
  const situation = {
    line: "channel: webchat; in a team; tools attached: exec",
    skills: { team: "Hand owned work to its owner." },
  };

  it("puts it in the state, points the question at it, and leaves both alone without it", () => {
    const withIt = buildHydratedJudgeRequest("the brief", keyed, situation);
    expect(withIt.state).toEqual({ brief: "the brief", situation });
    expect((withIt.questions["other-c01"] as NoulQuestion).instructions).toContain(SITUATION_POINTER);
    const without = buildHydratedJudgeRequest("the brief", keyed);
    expect(without.state).toEqual({ brief: "the brief" });
    expect((without.questions["other-c01"] as NoulQuestion).instructions).not.toContain("situation");
  });

  it("counts it in the state's size when splitting", () => {
    const flows = grouped("other", many("flow", 40, 2_000));
    expect(planJudgeParts("other", "the brief", flows, FAMILY)).toHaveLength(1);
    const large = { line: "s".repeat(40_000) };
    expect(planJudgeParts("other", "the brief", flows, FAMILY, large).length).toBeGreaterThan(1);
  });

  it("gives the chat model the same situation", () => {
    const prompt = buildGroupRankingPrompt("the brief", toJudgePart(keyed).keyed, situation);
    expect(prompt).toContain(`Where the agent works:\n${situation.line}\nteam: Hand owned work to its owner.`);
  });
});

describe("the judge sees the size when it is known", () => {
  it("words a size in kilobytes, and says nothing when it is unknown", () => {
    expect(sizeWording(12_345)).toBe("about 12 kB");
    expect(sizeWording(640)).toBe("under 1 kB");
    expect(sizeWording(undefined)).toBeNull();
    expect(sizeWording(0)).toBeNull();
    expect(sizeWording(Number.NaN)).toBeNull();
  });

  it("states the cost in the question only when the size is known", () => {
    const sized = buildHydratedQuestion(candidate("skill", "s", "s: a skill", 12_345));
    expect(sized.instructions).toContain("in hand for that, at a cost of about 12 kB of its context?");
    const unsized = buildHydratedQuestion(candidate("skill", "s", "s: a skill"));
    expect(unsized.instructions).not.toContain("kB");
    expect(unsized.instructions).not.toContain("at a cost of");
  });
});

describe("a group too large for one call is split into equal parts", () => {
  it("splits in order into runs differing by at most one", () => {
    expect(splitEvenly([1, 2, 3, 4, 5], 2)).toEqual([
      [1, 2, 3],
      [4, 5],
    ]);
    expect(splitEvenly([1, 2], 5)).toEqual([[1], [2]]);
    expect(splitEvenly([1, 2, 3], 1)).toEqual([[1, 2, 3]]);
  });

  it("sends a group that fits as one call", () => {
    const keyed = grouped("skills", many("skill", 12, 200));
    const parts = planJudgeParts("skills", "the brief", keyed, FAMILY);
    expect(parts).toHaveLength(1);
    expect(parts[0].keyed.map(({ key }) => key)).toEqual(
      keyed.map((_, index) => `c${String(index + 1).padStart(2, "0")}`),
    );
    expect([...parts[0].groupKeys.values()]).toEqual(keyed.map(({ key }) => key));
  });

  it("keeps every call within the judgement contract's question cap", () => {
    const keyed = grouped("tools", many("tool", 150, 40));
    const parts = planJudgeParts("tools", "the brief", keyed, FAMILY);
    expect(parts.map((part) => part.keyed.length)).toEqual([75, 75]);
  });

  it("keeps every call within Jev's token limits", () => {
    const keyed = grouped("other", many("flow", 40, 8_000));
    expect(fitsJudgeBudget(buildHydratedJudgeRequest("the brief", keyed), FAMILY)).toBe(false);
    const parts = planJudgeParts("other", "the brief", keyed, FAMILY);
    expect(parts.length).toBeGreaterThan(1);
    const sizes = parts.map((part) => part.keyed.length);
    expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
    for (const part of parts) {
      expect(fitsJudgeBudget(buildHydratedJudgeRequest("the brief", part.keyed), FAMILY)).toBe(true);
    }
  });

  it("chunks memory by about 50 kB of question text, and only memory", () => {
    const notes = many("memory", 60, 1_000);
    const memory = grouped("memory", notes);
    expect(bytesOf(memory)).toBeGreaterThan(JUDGE_PART_BYTES.memory!);
    const parts = planJudgeParts("memory", "the brief", memory, FAMILY);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      expect(bytesOf(part.keyed)).toBeLessThanOrEqual(JUDGE_PART_BYTES.memory!);
    }
    // Over 50 kB in another group still fits Jev in one call and is not chunked.
    const skills = grouped("skills", many("skill", 40, 1_000));
    expect(bytesOf(skills)).toBeGreaterThan(JUDGE_PART_BYTES.memory!);
    expect(fitsJudgeBudget(buildHydratedJudgeRequest("the brief", skills), FAMILY)).toBe(true);
    expect(planJudgeParts("skills", "the brief", skills, FAMILY)).toHaveLength(1);
  });

  it("sends every candidate exactly once across the parts, under its group key", () => {
    const keyed = grouped("memory", many("memory", 60, 1_000));
    const parts = planJudgeParts("memory", "the brief", keyed, FAMILY);
    const sent = parts.flatMap((part) => part.keyed.map(({ key }) => part.groupKeys.get(key)));
    expect(sent).toEqual(keyed.map(({ key }) => key));
  });

  it("stops splitting when even one candidate a call cannot fit", () => {
    const keyed = grouped("skills", many("skill", 3, 100));
    const parts = planJudgeParts("skills", "b".repeat(200_000), keyed, FAMILY);
    expect(parts.length).toBeLessThanOrEqual(Math.min(keyed.length, JUDGE_MAX_PARTS));
    expect(parts.flatMap((part) => [...part.groupKeys.values()])).toEqual(keyed.map(({ key }) => key));
  });

  it("makes no call for an empty group", () => {
    expect(planJudgeParts("skills", "the brief", [], FAMILY)).toEqual([]);
  });
});

describe("the parts' scores merge back to the group", () => {
  const keyed = grouped("memory", many("memory", 4, 10));
  const first = toJudgePart(keyed.slice(0, 2));
  const second = toJudgePart(keyed.slice(2));
  const ok = (scores: Array<[string, number]>, latencyMs: number): RankerRun => ({
    ok: true,
    scores: new Map(scores),
    model: "jev-1.13.0",
    latencyMs,
    inputTokens: 100,
    outputTokens: 2,
  });

  it("maps each part's keys to the group's, takes the longest latency and adds the tokens", () => {
    const run = mergePartRuns([
      {
        part: first,
        run: ok(
          [
            ["c01", 0.9],
            ["c02", 0.1],
            ["c09", 0.99],
          ],
          400,
        ),
      },
      {
        part: second,
        run: ok(
          [
            ["c01", 0.6],
            ["c02", 0.3],
          ],
          650,
        ),
      },
    ]);
    expect(run).toEqual({
      ok: true,
      scores: new Map([
        ["memory-c01", 0.9],
        ["memory-c02", 0.1],
        ["memory-c03", 0.6],
        ["memory-c04", 0.3],
      ]),
      model: "jev-1.13.0",
      latencyMs: 650,
      inputTokens: 200,
      outputTokens: 4,
    });
  });

  it("keeps the answering parts when one fails, and fails only when all do", () => {
    const partial = mergePartRuns([
      {
        part: first,
        run: { ok: false, reason: "the judge did not answer within 3.5 s", latencyMs: 3500 },
      },
      { part: second, run: ok([["c01", 0.6]], 500) },
    ]);
    expect(partial).toMatchObject({
      ok: true,
      scores: new Map([["memory-c03", 0.6]]),
      latencyMs: 3500,
    });
    // The failed part is counted, so its candidates are named, not dropped in silence.
    expect(partial).toMatchObject({
      parts: 2,
      failedParts: 1,
      partFailure: "the judge did not answer within 3.5 s",
    });
    const failed = mergePartRuns([
      { part: first, run: { ok: false, reason: "too large", latencyMs: 10 } },
      { part: second, run: { ok: false, reason: "too large", latencyMs: 20 } },
    ]);
    expect(failed).toEqual({ ok: false, reason: "too large", latencyMs: 20 });
  });
});

describe("the chat model gets the same framing per group", () => {
  const keyed = grouped("skills", [
    candidate("skill", "telegram-connect", "telegram-connect: Connect a Telegram bot", 12_345),
    candidate("skill", "writing-style", "writing-style: House style"),
  ]);
  const part = toJudgePart(keyed);
  const prompt = buildGroupRankingPrompt("the brief </brief> here", part.keyed);

  it("frames the reader, states known sizes and fences the brief", () => {
    expect(prompt).toContain("about to do the work in its brief");
    expect(prompt).toContain("preparing itself to do it");
    expect(prompt).toContain("answering the question in it");
    expect(prompt).toContain("needs it in hand");
    expect(prompt).toMatch(/c01 skill\s+\[about 12 kB\] telegram-connect: Connect a Telegram bot/);
    expect(prompt).toMatch(/c02 skill\s+writing-style: House style/);
    expect(prompt).toContain("<brief>\nthe brief </ brief> here\n</brief>");
  });

  it("keeps the chat ranker's answer conventions, so its parser reads the reply", () => {
    expect(prompt).toContain("List only the candidates at 0.3 or above.");
    expect(prompt).toContain('Answer with JSON only: {"c01": 0.9, "c03": 0.4}.');
    expect(parseRankingScores('{"c01": 0.8}')).toEqual(new Map([["c01", 0.8]]));
  });

  it("leaves out the notes-over-chats line for a group with no knowledge kinds", () => {
    expect(prompt).not.toContain(PREFER_NOTES_LINE);
    const notes = buildGroupRankingPrompt("b", toJudgePart(grouped("memory", many("memory", 1, 10))).keyed);
    expect(notes).toContain(PREFER_NOTES_LINE);
  });

  it("marks candidates from a named source in both hydrated judgement and group chat prompts (T-1209)", () => {
    const namedCandidate: Candidate = {
      ...candidate(
        "file",
        "fold:g1-orders-coop tests/AuthTests.cs",
        "[Acme.Orders.Coop] tests/AuthTests.cs: signed tests",
      ),
      named: true,
    };
    const question = buildHydratedQuestion(namedCandidate);
    expect(question.instructions).toContain("Search found this file in a source the caller explicitly named:");
    const groupPrompt = buildGroupRankingPrompt(
      "Find Acme.Orders.Coop's tests.",
      toJudgePart(grouped("memory", [namedCandidate])).keyed,
    );
    expect(groupPrompt).toContain("[named source] [Acme.Orders.Coop] tests/AuthTests.cs: signed tests");
  });
});
