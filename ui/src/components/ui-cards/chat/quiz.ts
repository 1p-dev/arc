/**
 * Three readings of the quiz skill's cards (DECISIONS 88) for the chat's eager code: whether a question's answer has
 * been shown (the canon's `choiceRevealed`), so its answered tag offers no change of mind; the reveal's verdict on a
 * press's pick (the canon's `readChoiceReveal`), so the answer bubble draws right or wrong; and a deck's marks counted
 * (the canon's `readDeckMarks`), so an answer reads "Knew 5 · Not yet 2". This file exists because importing the canon
 * here would move the whole catalogue into every chat's first load, and the chat page's eager graph carries nothing of
 * ui-cards but chat/ (host/eager-graph.test.ts), as `reservedActions.ts` says; quiz.test.ts holds each to the canon's
 * own over the same inputs, and the marks' words are the canon's type.
 */
import type { DeckMark } from "../host/canon";

const KNEW: DeckMark = "knew";
const NOT_YET: DeckMark = "not-yet";
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

type Spec = { components?: unknown };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && [null, Object.prototype].includes(Object.getPrototypeOf(value));

/** An absolute `{ path }` binding's path, else undefined. */
const absolute = (value: unknown): string | undefined =>
  isRecord(value) && Object.keys(value).length === 1 && typeof value.path === "string" && value.path.startsWith("/") ? value.path : undefined;

function at(data: unknown, path: string): unknown {
  let current = data;
  for (const segment of path.split("/").slice(1)) {
    const key = segment.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(current)) current = Number.isInteger(Number(key)) && Number(key) >= 0 ? current[Number(key)] : undefined;
    else if (isRecord(current) && Object.prototype.hasOwnProperty.call(current, key)) current = current[key];
    else return undefined;
  }
  return current;
}

const words = (value: unknown): string[] => (typeof value === "string" ? [value] : Array.isArray(value) ? value : []);

/** Each question on the card (a ChoiceCards with an action and an absolute `value`) whose reveal reads: its value's
 * path and the right answers. */
function questions(spec: Spec | null | undefined, data: unknown): Array<{ valuePath: string; answers: string[] }> {
  const components = Array.isArray(spec?.components) ? spec.components : [];
  const out: Array<{ valuePath: string; answers: string[] }> = [];
  for (const component of components) {
    if (!isRecord(component) || component.component !== "ChoiceCards" || component.action === undefined) continue;
    const valuePath = absolute(component.value);
    if (!valuePath) continue;
    const raw = component.reveal;
    const bound = isRecord(raw) && Object.keys(raw).length === 1 && typeof raw.path === "string";
    const reveal = bound ? (absolute(raw) ? at(data, raw.path as string) : undefined) : raw;
    const answer = isRecord(reveal) ? reveal.answer : undefined;
    const answers = words(answer);
    const readable = (typeof answer === "string" || Array.isArray(answer)) && answers.length > 0 && answers.every((item) => typeof item === "string" && item !== "");
    if (readable) out.push({ valuePath, answers });
  }
  return out;
}

const picked = (value: unknown): string[] => words(value).filter((item) => typeof item === "string" && item !== "");

/** Whether the card holds a question with an action whose answer has been shown: a reveal that reads and a pick. */
export function questionRevealed(spec: Spec | null | undefined, data: unknown): boolean {
  return questions(spec, data).some(({ valuePath }) => picked(at(data, valuePath)).length > 0);
}

/**
 * The reveal's own verdict on the pick a press sent (the canon's `readChoiceReveal`): right when it is the answer, all
 * of a list's and nothing else, wrong otherwise; null when the card asks no question whose reveal reads, or the press
 * carries no pick for it. The answer bubble draws it, so a wrong pick is never ticked (live check 2026-10-12, fault 5).
 * `values` is the press's, keyed by the value's path without its leading slash.
 */
export function revealVerdict(spec: Spec | null | undefined, data: unknown, values: Record<string, unknown>): "right" | "wrong" | null {
  for (const { valuePath, answers } of questions(spec, data)) {
    const key = valuePath.slice(1);
    const chosen = new Set(picked(Object.prototype.hasOwnProperty.call(values, key) ? values[key] : undefined));
    if (chosen.size === 0) continue;
    const right = new Set(answers);
    return chosen.size === right.size && [...chosen].every((item) => right.has(item)) ? "right" : "wrong";
  }
  return null;
}

/** A deck's marks counted, or null when the value is not one: a record of a card's value to knew or not-yet. */
export function deckMarkCounts(value: unknown): { knew: number; notYet: number } | null {
  if (!isRecord(value)) return null;
  const marks = Object.entries(value);
  if (marks.length === 0 || marks.some(([key, mark]) => PROTOTYPE_KEYS.has(key) || (mark !== KNEW && mark !== NOT_YET))) return null;
  const knew = marks.filter(([, mark]) => mark === KNEW).length;
  return { knew, notYet: marks.length - knew };
}
