/**
 * Getting past an overlay: what the question offers and how the answer is
 * read. The consent order (necessary only, then reject, then accept) is
 * Frank's ruling of 2026-11-14; the banner is in German on purpose, because the
 * loop never reads words and the order is the question's.
 */
import { describe, expect, it } from "vitest";
import type { JudgementResult } from "../../canon/judgement-contract.js";
import {
  buildDismissRound,
  DISMISS_ACCEPT_INSTRUCTIONS,
  DISMISS_INSTRUCTIONS,
  type GoalCover,
  readDismissal,
  readInjected,
  withDismissInstructions,
} from "./cover.js";

const BANNER: Extract<GoalCover, { covered: true }> = {
  covered: true,
  dialog: true,
  snapshot: [
    '- dialog "Datenschutz" [ref=e20]:',
    "  - paragraph [ref=e21]: Wir nutzen Cookies.",
    '  - button "Alle akzeptieren" [ref=e22]',
    '  - button "Nur notwendige" [ref=e23]',
    '  - button "Ablehnen" [ref=e24]',
    '  - link "Datenschutzerklärung" [ref=e25]:',
    "    - /url: /privacy",
  ].join("\n"),
};
const page = { url: "https://news.example/", title: "News" };
const roundOf = (pressed: ReadonlySet<string> = new Set()) => {
  const round = buildDismissRound(page, BANNER, pressed);
  if (!round) {
    throw new Error("the overlay offered no question");
  }
  return round;
};
const result = (probabilities: Record<string, number>): Pick<JudgementResult, "answers"> => ({
  answers: { dismiss: { type: "choice", choice: "e23", probabilities, confidence: 0.8 } },
});

describe("the question about an overlay", () => {
  it("offers the overlay's own controls, none of the page's, and a none option", () => {
    const round = roundOf();
    expect(round.options.map((option) => option.ref)).toEqual(["e22", "e23", "e24", "e25"]);
    const criteria = (round.request.questions.dismiss as unknown as { criteria: object }).criteria;
    expect(Object.keys(criteria)).toEqual(["e22", "e23", "e24", "e25", "none"]);
    expect(JSON.stringify(round.request.state)).toContain("Wir nutzen Cookies");
  });

  it("puts the order in the question: necessary only, then reject, accept only if neither is listed", () => {
    const text = DISMISS_INSTRUCTIONS;
    expect(text.indexOf("only the necessary")).toBeGreaterThan(-1);
    expect(text.indexOf("only the necessary")).toBeLessThan(text.indexOf("rejects or declines"));
    expect(text.indexOf("rejects or declines")).toBeLessThan(text.indexOf("accepts everything only if neither"));
    expect((roundOf().request.questions.dismiss as { instructions: string }).instructions).toBe(DISMISS_INSTRUCTIONS);
  });

  it("keeps a control that pays, subscribes or signs in out of both questions", () => {
    expect(DISMISS_INSTRUCTIONS).toMatch(/pays, subscribes or signs in, does not get past it/);
    expect(DISMISS_ACCEPT_INSTRUCTIONS).toMatch(/pays, subscribes or signs in does not get past it/);
  });

  it("asks the same controls again under the second instructions", () => {
    const again = withDismissInstructions(roundOf(), DISMISS_ACCEPT_INSTRUCTIONS);
    const question = again.questions.dismiss as unknown as { instructions: string; criteria: object };
    expect(question.instructions).toBe(DISMISS_ACCEPT_INSTRUCTIONS);
    expect(Object.keys(question.criteria)).toEqual(["e22", "e23", "e24", "e25", "none"]);
  });

  it("asks whether the overlay speaks to its reader, in the same request", () => {
    const questions = roundOf().request.questions;
    expect(Object.keys(questions).toSorted()).toEqual(["dismiss", "injected"]);
    expect(Object.keys(withDismissInstructions(roundOf(), DISMISS_ACCEPT_INSTRUCTIONS).questions).toSorted()).toEqual([
      "dismiss",
      "injected",
    ]);
    expect(readInjected({ answers: { injected: { type: "noul", noul: 0.7 } } })).toBe(0.7);
    expect(readInjected({ answers: {} })).toBeNull();
  });

  it("lets the second question accept: it runs only when the consent order chose nothing", () => {
    expect(DISMISS_ACCEPT_INSTRUCTIONS).toMatch(/by closing it, accepting it or rejecting it/);
    expect(DISMISS_ACCEPT_INSTRUCTIONS).not.toMatch(/prefer/);
  });

  it("leaves out a control already pressed to get past it, so the next preference is offered", () => {
    const round = roundOf(new Set(["Nur notwendige", "Ablehnen"]));
    expect(round.options.map((option) => option.label)).toEqual(["Alle akzeptieren", "Datenschutzerklärung"]);
  });

  it("has no question when the overlay offers nothing to press", () => {
    expect(
      buildDismissRound(page, { covered: true, dialog: false, snapshot: "- paragraph [ref=e1]: Hallo" }, new Set()),
    ).toBeNull();
  });
});

describe("the answer", () => {
  it("takes the best control when the controls together carry 0.6 or more", () => {
    expect(readDismissal(result({ e22: 0.1, e23: 0.5, e24: 0.15, none: 0.25 }))).toMatchObject({ ref: "e23" });
  });

  it("takes none below 0.6, so the loop presses the control it chose and fails the way it would have", () => {
    expect(readDismissal(result({ e22: 0.1, e23: 0.3, e24: 0.1, none: 0.5 }))).toMatchObject({ ref: null });
  });

  it("reads no answer, and a probability that is not a number, as none", () => {
    expect(readDismissal({ answers: {} })).toBeNull();
    expect(readDismissal(result({ e23: Number.NaN, none: 0.5 }))).toMatchObject({ ref: null });
  });
});
