/**
 * The decision contract's typed questions as a chat prompt, and a chat
 * model's reply read back into the contract's answers, for the decision
 * service's opt-in chat fallback (chat-fallback.runtime.ts). A chat model
 * names one answer per question; it gives no distribution, so the chosen
 * option, level or verdict gets the whole probability and the result is
 * marked `chat` (canon/judgement-contract.ts).
 */

import type {
  JudgementAnswer,
  JudgementDescription,
  JudgementQuestions,
  JudgementState,
} from "../canon/judgement-contract.js";

function text(value: JudgementDescription | JudgementState | null | undefined): string {
  if (value === null || value === undefined) {
    return "";
  }
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

/** One prompt asking every question about the state, answered as one JSON object keyed by question id. */
export function chatQuestionsPrompt(state: JudgementState, questions: JudgementQuestions): string {
  const parts = [
    "Answer the questions about the material below. Reply with one JSON object and nothing else, keyed by question id:",
    "- a choice question: the id of the one option that fits, as a string;",
    "- a score question: the number of the level that fits, 0 for the first;",
    "- a yes-or-no question: true or false.",
    "",
    "Material:",
    text(state),
    "",
    "Questions:",
  ];
  for (const [id, question] of Object.entries(questions)) {
    if (question.type === "choice") {
      parts.push(`### ${id} (choice)`, text(question.instructions), "Options:");
      for (const [option, meaning] of Object.entries(question.criteria)) {
        parts.push(meaning ? `- ${option}: ${text(meaning)}` : `- ${option}`);
      }
    } else if (question.type === "score") {
      parts.push(`### ${id} (score)`, text(question.instructions), "Levels:");
      question.criteria.forEach((level, index) => parts.push(`${index}. ${text(level)}`));
    } else {
      parts.push(`### ${id} (yes or no)`, text(question.instructions));
      if (question.criteria?.true) {
        parts.push(`true: ${text(question.criteria.true)}`);
      }
      if (question.criteria?.false) {
        parts.push(`false: ${text(question.criteria.false)}`);
      }
    }
    parts.push("");
  }
  return parts.join("\n");
}

function readObject(reply: string): Record<string, unknown> | null {
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  if (start === -1 || end <= start) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(reply.slice(start, end + 1));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function readVerdict(value: unknown): boolean | null {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    const word = value.trim().toLowerCase();
    return word === "true" || word === "yes" ? true : word === "false" || word === "no" ? false : null;
  }
  return null;
}

/** The reply's answers, or null when any question is unanswered or its answer is not one it allows. */
export function readChatAnswers(reply: string, questions: JudgementQuestions): Record<string, JudgementAnswer> | null {
  const raw = readObject(reply);
  if (!raw) {
    return null;
  }
  const answers: Record<string, JudgementAnswer> = {};
  for (const [id, question] of Object.entries(questions)) {
    const value = raw[id];
    if (question.type === "choice") {
      const options = Object.keys(question.criteria);
      if (typeof value !== "string" || !options.includes(value)) {
        return null;
      }
      answers[id] = {
        type: "choice",
        choice: value,
        probabilities: Object.fromEntries(options.map((option) => [option, option === value ? 1 : 0])),
        confidence: 1,
      };
    } else if (question.type === "score") {
      const level = typeof value === "string" ? Number(value) : value;
      if (typeof level !== "number" || !Number.isInteger(level) || level < 0 || level >= question.criteria.length) {
        return null;
      }
      answers[id] = {
        type: "score",
        score: level,
        probabilities: Object.fromEntries(
          question.criteria.map((_, index) => [String(index), index === level ? 1 : 0]),
        ),
        confidence: 1,
      };
    } else {
      const verdict = readVerdict(value);
      if (verdict === null) {
        return null;
      }
      answers[id] = { type: "noul", noul: verdict ? 1 : 0 };
    }
  }
  return answers;
}
