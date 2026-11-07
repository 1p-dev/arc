/**
 * One stage of a hydrated search failing is that stage's problem, never the
 * call's (Frank, 2026-11-07): the stage is caught, the rest carries on, and
 * the account line says what went wrong in a few words.
 */

import { formatErrorMessage } from "../../infra/errors.js";

/** The longest error text a problem line quotes. */
const PROBLEM_TEXT_MAX = 160;

/** An error as a problem line quotes it: one line, cut short. */
export function problemText(error: unknown): string {
  const text = formatErrorMessage(error).replace(/\s+/g, " ").trim() || "unknown error";
  return text.length > PROBLEM_TEXT_MAX ? `${text.slice(0, PROBLEM_TEXT_MAX - 1)}…` : text;
}

/**
 * Run one stage; when it throws, note the problem and answer with the
 * fallback, so the search goes on without what that stage would have added.
 */
export async function orProblem<T>(problems: string[], what: string, fallback: T, stage: () => Promise<T>): Promise<T> {
  try {
    return await stage();
  } catch (error) {
    problems.push(`${what} (${problemText(error)})`);
    return fallback;
  }
}
