/**
 * A goal round too large for one call is asked in parts, never cut: Wikipedia's Main Page offered 267
 * options and the contract takes 255 (a live run, 2026-11-14). The decision model is a fake that applies
 * the contract's own check to every request, and picks one element when it is offered.
 */
import { describe, expect, it } from "vitest";
import {
  type JudgementQuestions,
  type JudgementResult,
  validateJudgementRequest,
} from "../../canon/judgement-contract.js";
import { fitsJudgeBudget } from "../../judge/budget.js";
import { buildRound } from "./questions.js";
import { askRound } from "./split.js";
import { structuralValues } from "./view.js";

type Request = { state: unknown; questions: JudgementQuestions };

const PAGE = [
  "- main [ref=e1]:",
  '  - searchbox "Search Wikipedia" [ref=e2]',
  ...Array.from({ length: 266 }, (_, i) => `  - link "Article ${i}" [ref=e${10 + i}]:\n    - /url: /a${i}`),
].join("\n");

const fits = (request: Request) => fitsJudgeBudget(request as never, "typesafe");

function round() {
  return buildRound({
    page: { title: "Main Page", url: "https://en.wikipedia.org/wiki/Main_Page" },
    goal: "open the article about Article 250",
    doneWhen: "the article about Article 250",
    keys: {},
    history: [],
    view: structuralValues(PAGE),
    fits,
  });
}

/** Answers every question the way the contract allows, and picks `pick` (or says none) when asked a choice. */
function fakeJudge(pick: string | null, decoy?: string) {
  const asked: Request[] = [];
  const ask = async (request: Request): Promise<Pick<JudgementResult, "answers" | "chat">> => {
    const problems = validateJudgementRequest(request.state, request.questions);
    if (problems.length > 0) {
      throw new Error(problems.join("; "));
    }
    asked.push(request);
    const answers: JudgementResult["answers"] = {};
    for (const [id, question] of Object.entries(request.questions)) {
      if (question.type === "noul") {
        answers[id] = { type: "noul", noul: 0.05 };
        continue;
      }
      if (question.type !== "choice") {
        continue;
      }
      const offered = Object.keys(question.criteria);
      const choice = pick && offered.includes(pick) ? pick : decoy && offered.includes(decoy) ? decoy : "none";
      const p = choice === pick ? 0.92 : 0.65;
      answers[id] = {
        type: "choice",
        choice,
        probabilities: choice === "none" ? { none: 1 } : { [choice]: p, none: 1 - p },
        confidence: p,
      };
    }
    return { answers };
  };
  return { ask, asked };
}

const optionsOf = (request: Request, id: string): string[] => {
  const question = request.questions[id];
  return question?.type === "choice" ? Object.keys(question.criteria).filter((ref) => ref !== "none") : [];
};

describe("askRound on a page of 267 options", () => {
  it("picks the right element, which sits in the last part", async () => {
    const r = round();
    expect(r.clicks).toHaveLength(266);
    const judge = fakeJudge("e259");
    const result = await askRound(r, { ask: judge.ask, fits });
    const next = result.answers.next;
    expect(next?.type === "choice" && next.choice).toBe("e259");
    expect(next?.type === "choice" && next.probabilities.e259).toBeCloseTo(0.92);
  });

  it("asks every option exactly once in the parts, each part within the contract, and the state questions once", async () => {
    const r = round();
    const judge = fakeJudge("e259");
    await askRound(r, { ask: judge.ask, fits });
    const parts = judge.asked.filter((request) => "step0" in request.questions);
    const offered = parts.flatMap((request) => optionsOf(request, "step0"));
    // Only the first-round parts hold the page's options; a final round holds the winners.
    const firstRound = parts.filter((request) => optionsOf(request, "step0").length > 3);
    expect(firstRound.length).toBeGreaterThan(1);
    expect(firstRound.flatMap((request) => optionsOf(request, "step0")).toSorted()).toEqual(
      r.clicks.map((click) => click.ref).toSorted(),
    );
    expect(offered.length).toBeGreaterThanOrEqual(r.clicks.length);
    expect(judge.asked.filter((request) => "done" in request.questions)).toHaveLength(1);
  });

  it("meets the parts' winners in a final round when two parts bring different elements forward", async () => {
    const r = round();
    const judge = fakeJudge("e259", "e10");
    const result = await askRound(r, { ask: judge.ask, fits });
    const last = judge.asked[judge.asked.length - 1];
    expect(optionsOf(last, "step0").toSorted()).toEqual(["e10", "e259"]);
    const next = result.answers.next;
    expect(next?.type === "choice" && next.choice).toBe("e259");
  });

  it("answers none when every part says none", async () => {
    const result = await askRound(round(), { ask: fakeJudge(null).ask, fits });
    const next = result.answers.next;
    expect(next?.type === "choice" && next.choice).toBe("none");
  });

  it("counts every request it made", async () => {
    const judge = fakeJudge("e259", "e10");
    const result = await askRound(round(), { ask: judge.ask, fits });
    expect(result.calls).toBe(judge.asked.length);
    expect(result.calls).toBeGreaterThanOrEqual(4);
  });

  it("is one call when the round fits", async () => {
    const small = buildRound({
      page: { title: "t", url: "https://x.example/" },
      goal: "open Article 1",
      doneWhen: "Article 1",
      keys: {},
      history: [],
      view: structuralValues(PAGE.split("\n").slice(0, 40).join("\n")),
      fits,
    });
    const judge = fakeJudge("e11");
    const result = await askRound(small, { ask: judge.ask, fits });
    expect(result.calls).toBe(1);
    expect(judge.asked).toHaveLength(1);
  });

  it("is a chat answer when a chat model answered any part, so the loop refuses it", async () => {
    const judge = fakeJudge("e259");
    let n = 0;
    const result = await askRound(round(), {
      ask: async (request) => ({ ...(await judge.ask(request)), ...(++n === 2 ? { chat: true as const } : {}) }),
      fits,
    });
    expect(result.chat).toBe(true);
  });

  it("fails when a part fails, so the loop can ask again", async () => {
    let n = 0;
    const judge = fakeJudge("e259");
    await expect(
      askRound(round(), {
        ask: async (request) => {
          if (++n === 2) {
            throw new Error("timed out");
          }
          return judge.ask(request);
        },
        fits,
      }),
    ).rejects.toThrow("timed out");
  });
});
