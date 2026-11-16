/**
 * A locate too big for one judgement request is split, never cut down: every
 * option is asked in some part, the parts run in parallel, and their winners
 * meet in a final round (operator, 2026-11-02). The judgement call is a fake.
 */
import { describe, expect, it } from "vitest";
import type { JudgementResult } from "../../canon/judgement-contract.js";
import type { LocateCandidate } from "./candidates.js";
import type { LocateJudgeRequest } from "./questions.js";
import { judgeLocate, locateShape, planFirstRound } from "./rounds.js";

const PAGE = { title: "東京都", url: "https://ja.wikipedia.org/wiki/東京都" };
const STEP = [{ kind: "click" as const, find: "edit the History section" }];

function candidate(order: number, label: string): LocateCandidate {
  return { ref: `e${order}`, role: "link", label, near: "", section: "", after: "", order };
}

/** A Japanese page whose options cannot fit one request. */
const BIG = Array.from({ length: 254 }, (_, index) =>
  candidate(index, `東京都の歴史と地理について説明する長い見出し${index}`.repeat(4)),
);

function optionsIn(request: LocateJudgeRequest, step = "step0"): string[] {
  const question = request.questions[step];
  return question?.type === "choice" ? Object.keys(question.criteria).filter((ref) => ref !== "none") : [];
}

/** A judgement model that picks `pick` when it is offered, and otherwise says none or a decoy. */
function fakeJudge(pick: string, decoy?: string) {
  const asked: LocateJudgeRequest[] = [];
  const ask = async (request: LocateJudgeRequest): Promise<Pick<JudgementResult, "answers" | "usage">> => {
    asked.push(request);
    const answers: JudgementResult["answers"] = {};
    for (const step of Object.keys(request.questions)) {
      const offered = optionsIn(request, step);
      const choice = offered.includes(pick) ? pick : decoy && offered.includes(decoy) ? decoy : "none";
      const p = choice === pick ? 0.9 : 0.6;
      answers[step] = {
        type: "choice",
        choice,
        probabilities: { [choice]: p, ...(choice === "none" ? {} : { none: 1 - p }) },
        confidence: p,
      };
    }
    return { answers, usage: { inputTokens: 1000, outputTokens: 0 } };
  };
  return { ask, asked };
}

describe("planFirstRound", () => {
  it("is one request when the options fit", () => {
    expect(planFirstRound(locateShape(STEP, PAGE, "typesafe"), [BIG.slice(0, 10)])).toHaveLength(1);
  });

  it("splits options that do not fit into parts that each fit, offering every option exactly once", () => {
    const rounds = planFirstRound(locateShape(STEP, PAGE, "typesafe"), [BIG]);
    expect(rounds.length).toBeGreaterThan(1);
    const offered = rounds.flatMap((round) => optionsIn(round.request));
    expect(offered.toSorted()).toEqual(BIG.map((entry) => entry.ref).toSorted());
  });
});

describe("judgeLocate", () => {
  it("asks once when everything fits", async () => {
    const judge = fakeJudge("e3");
    const result = await judgeLocate({
      steps: STEP,
      optionsPerStep: [BIG.slice(0, 10)],
      page: PAGE,
      tokenizerFamily: "typesafe",
      ask: judge.ask,
    });
    expect(result).toMatchObject({ calls: 1, rounds: 1 });
    expect(result.answers[0]?.ref).toBe("e3");
  });

  it("finds an element in the last part of a split page, past a confident decoy in the first", async () => {
    const judge = fakeJudge("e250", "e2");
    const result = await judgeLocate({
      steps: STEP,
      optionsPerStep: [BIG],
      page: PAGE,
      tokenizerFamily: "typesafe",
      ask: judge.ask,
    });
    expect(result.rounds).toBe(2);
    // The final round offers the parts' winners and nothing else.
    expect(optionsIn(judge.asked[judge.asked.length - 1]).toSorted()).toEqual(["e2", "e250"]);
    expect(result.answers[0]?.ref).toBe("e250");
  });

  it("needs no final round when only one part brings an element forward", async () => {
    const judge = fakeJudge("e250");
    const result = await judgeLocate({
      steps: STEP,
      optionsPerStep: [BIG],
      page: PAGE,
      tokenizerFamily: "typesafe",
      ask: judge.ask,
    });
    expect(result.rounds).toBe(1);
    expect(result.answers[0]?.ref).toBe("e250");
  });

  it("answers none when every part says none", async () => {
    const judge = fakeJudge("e9999");
    const result = await judgeLocate({
      steps: STEP,
      optionsPerStep: [BIG],
      page: PAGE,
      tokenizerFamily: "typesafe",
      ask: judge.ask,
    });
    expect(result.answers[0]?.ref).toBe("none");
  });
});
