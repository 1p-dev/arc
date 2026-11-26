/**
 * The answer buttons of a question the operator is asked, in the one order every surface draws them (Frank, 26 Nov
 * 2026: "make sure the buttons are simple and properly organized"): the asker's recommended choice first, then the
 * other options in the asker's order, each once. Telegram shows the same order, the recommended choice marked "✓ "
 * (`runtime/src/channels/operator/choices.ts`, `orderedOperatorChoices`).
 *
 * A recommendation is filed as one option's exact text when it names one (the runtime matches it in any case); one
 * that names none is a choice of its own, first. A press answers with the choice's whole text, whatever its label shows.
 *
 * Plain values only, with no React, so Live arc gets the same order through the bundle Arc ships to apps.
 */

/** A label past this many characters is cut with an ellipsis; the whole text stays on hover and for screen readers. */
export const CHOICE_LABEL_CHARS = 32;

/** Up to this many choices all show; past it, the first `CHOICES_SHOWN_FOLDED` show and the rest fold behind "N more". */
export const CHOICES_UNFOLDED = 4;
export const CHOICES_SHOWN_FOLDED = 3;

export type QuestionChoice = {
  /** What a press answers with: the option's or the recommendation's whole text. */
  answer: string;
  /** What the button shows: the answer, cut past `CHOICE_LABEL_CHARS`. */
  label: string;
  /** Whether the label is cut, so the button carries the whole text for hover and screen readers. */
  cut: boolean;
  /** The asker's recommended answer: first, and the only one highlighted. */
  recommended: boolean;
};

const filled = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

function labelOf(answer: string): { label: string; cut: boolean } {
  const chars = Array.from(answer.trim());
  if (chars.length <= CHOICE_LABEL_CHARS) return { label: answer.trim(), cut: false };
  return { label: `${chars.slice(0, CHOICE_LABEL_CHARS - 1).join("").trimEnd()}…`, cut: true };
}

const choice = (answer: string, recommended: boolean): QuestionChoice => ({ answer, ...labelOf(answer), recommended });

/** The choices in the order they show: the recommended one first, then the rest of the options, none twice. */
export function questionChoices(options: unknown, recommendation?: unknown): QuestionChoice[] {
  const seen = new Set<string>();
  const list: string[] = [];
  for (const option of Array.isArray(options) ? options : []) {
    if (!filled(option) || seen.has(option)) continue;
    seen.add(option);
    list.push(option);
  }
  if (!filled(recommendation)) return list.map((answer) => choice(answer, false));
  const wanted = recommendation.trim();
  const fold = wanted.toLowerCase();
  const named = list.find((option) => option === wanted) ?? list.find((option) => option.trim().toLowerCase() === fold);
  const first = named ?? wanted;
  return [choice(first, true), ...list.filter((option) => option !== named).map((answer) => choice(answer, false))];
}

/**
 * Which choices show: all of them up to `CHOICES_UNFOLDED`, else the first `CHOICES_SHOWN_FOLDED` (the recommended one
 * among them, as it is first) and a count of the rest, until the person opens them.
 */
export function shownChoices(choices: readonly QuestionChoice[], open: boolean): { shown: QuestionChoice[]; folded: number } {
  if (open || choices.length <= CHOICES_UNFOLDED) return { shown: [...choices], folded: 0 };
  return { shown: choices.slice(0, CHOICES_SHOWN_FOLDED), folded: choices.length - CHOICES_SHOWN_FOLDED };
}
