/**
 * Two readings of the quiz skill's cards (DECISIONS 88) for the chat's eager code: whether a question's answer has been
 * shown (the canon's `choiceRevealed`), so its answered tag offers no change of mind, and a deck's marks counted (the
 * canon's `readDeckMarks`), so an answer reads "Knew 5 · Not yet 2". This file exists because importing the canon here
 * would move the whole catalogue into every chat's first load, and the chat page's eager graph carries nothing of
 * ui-cards but chat/ (host/eager-graph.test.ts), as `reservedActions.ts` says; quiz.test.ts holds both to the canon's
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

/** Whether the card holds a question with an action whose answer has been shown: a reveal that reads and a pick. */
export function questionRevealed(spec: Spec | null | undefined, data: unknown): boolean {
  const components = Array.isArray(spec?.components) ? spec.components : [];
  return components.some((component) => {
    if (!isRecord(component) || component.component !== "ChoiceCards" || component.action === undefined) return false;
    const valuePath = absolute(component.value);
    if (!valuePath) return false;
    const raw = component.reveal;
    const bound = isRecord(raw) && Object.keys(raw).length === 1 && typeof raw.path === "string";
    const reveal = bound ? (absolute(raw) ? at(data, raw.path as string) : undefined) : raw;
    const answer = isRecord(reveal) ? reveal.answer : undefined;
    const answers = words(answer);
    const readable = (typeof answer === "string" || Array.isArray(answer)) && answers.length > 0 && answers.every((item) => typeof item === "string" && item !== "");
    return readable && words(at(data, valuePath)).some((item) => typeof item === "string" && item !== "");
  });
}

/** A deck's marks counted, or null when the value is not one: a record of a card's value to knew or not-yet. */
export function deckMarkCounts(value: unknown): { knew: number; notYet: number } | null {
  if (!isRecord(value)) return null;
  const marks = Object.entries(value);
  if (marks.length === 0 || marks.some(([key, mark]) => PROTOTYPE_KEYS.has(key) || (mark !== KNEW && mark !== NOT_YET))) return null;
  const knew = marks.filter(([, mark]) => mark === KNEW).length;
  return { knew, notYet: marks.length - knew };
}
