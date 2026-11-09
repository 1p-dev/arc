import { describe, expect, it } from "vitest";
import type { JudgementQuestions } from "../canon/judgement-contract.js";
import { chatQuestionsPrompt, readChatAnswers } from "./chat-questions.js";

/**
 * The chat fallback asks a chat model the contract's typed questions in one
 * prompt and reads its JSON reply back into the contract's answers; a reply
 * that leaves a question unanswered, or answers outside what it allows, is
 * unreadable, so the chat route tries the next model.
 */

const questions: JudgementQuestions = {
  model: { type: "choice", instructions: "Which model?", criteria: { opus: "Strongest", flash: "Fastest" } },
  urgency: { type: "score", instructions: "How urgent?", criteria: ["Not", "Somewhat", "Very"] },
  refund: { type: "noul", instructions: "Is a refund asked for?" },
};

describe("chatQuestionsPrompt", () => {
  it("states the material and every question with its options, levels or verdict", () => {
    const prompt = chatQuestionsPrompt({ request: "Refactor billing" }, questions);
    expect(prompt).toContain('"request": "Refactor billing"');
    expect(prompt).toContain("### model (choice)");
    expect(prompt).toContain("- opus: Strongest");
    expect(prompt).toContain("### urgency (score)");
    expect(prompt).toContain("2. Very");
    expect(prompt).toContain("### refund (yes or no)");
  });
});

describe("readChatAnswers", () => {
  it("reads a JSON reply, prose around it included, into the contract's answers", () => {
    const answers = readChatAnswers('Here you go:\n{"model": "flash", "urgency": 2, "refund": "no"}', questions);
    expect(answers).toEqual({
      model: { type: "choice", choice: "flash", probabilities: { opus: 0, flash: 1 }, confidence: 1 },
      urgency: { type: "score", score: 2, probabilities: { "0": 0, "1": 0, "2": 1 }, confidence: 1 },
      refund: { type: "noul", noul: 0 },
    });
  });

  it.each([
    ["no JSON at all", "I would pick flash."],
    ["a question left out", '{"model": "flash", "urgency": 1}'],
    ["an option it was not given", '{"model": "gpt", "urgency": 1, "refund": true}'],
    ["a level past the last", '{"model": "opus", "urgency": 3, "refund": true}'],
    ["a verdict that is not yes or no", '{"model": "opus", "urgency": 0, "refund": "maybe"}'],
  ])("reads nothing from %s", (_label, reply) => {
    expect(readChatAnswers(reply, questions)).toBeNull();
  });
});
