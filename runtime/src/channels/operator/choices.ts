/**
 * A question's choices (`operator_ask`'s `options`), on every channel.
 *
 * Where the channel renders buttons, each choice is a button whose value names
 * the request and the choice, `opr:<requestId>:<index>`. A press answers that
 * request, and only while it is pending, with the choice's text. On Telegram,
 * Slack and Discord the press reaches the handler the operator channel
 * registers for `opr`, which can tell the operator that the question has
 * closed; on other channels it comes back through the ordinary inbound path
 * as a message carrying that value. Everywhere else the choices are a
 * numbered list, and a reply of just a number, or of a choice's exact text,
 * picks that choice.
 * Anything else the operator writes is their answer as written. A press on
 * some other button (an agent's own) is never an answer to any question.
 *
 * Pure functions: the registry and the inbound hook share them.
 */

import type { InteractiveReply } from "../../interactive/payload.js";

/** The button value prefix. Short: Telegram caps a button's data at 64 bytes. */
export const OPERATOR_CHOICE_PREFIX = "opr";

const MAX_OPTIONS = 10;
const MAX_OPTION_LENGTH = 60;

/** The longest recommendation an asker may give: a short line, as it is drawn as a button. */
export const MAX_RECOMMENDATION_LENGTH = 80;

/** Trimmed, de-duplicated, at most ten, each short enough to be a button. Undefined for fewer than two. */
export function normaliseOperatorOptions(options: readonly unknown[] | undefined): string[] | undefined {
  if (!Array.isArray(options)) {
    return undefined;
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const option of options) {
    if (typeof option !== "string") {
      continue;
    }
    const trimmed = option.trim().slice(0, MAX_OPTION_LENGTH);
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(trimmed);
    if (out.length === MAX_OPTIONS) {
      break;
    }
  }
  return out.length >= 2 ? out : undefined;
}

/** Is this recommendation longer than an asker may give? Measured trimmed. */
export function recommendationTooLong(recommendation: string | undefined): boolean {
  return (recommendation?.trim().length ?? 0) > MAX_RECOMMENDATION_LENGTH;
}

/**
 * A recommendation as it is filed: trimmed, nothing when empty, and the
 * option's own text when it names one of the options in any case.
 */
export function normaliseOperatorRecommendation(
  recommendation: string | undefined,
  options: readonly string[] | undefined,
): string | undefined {
  const trimmed = recommendation?.trim();
  return trimmed ? (findChoice(options, trimmed) ?? trimmed) : undefined;
}

export function numberedOperatorOptions(options: readonly string[]): string {
  return options.map((option, index) => `${index + 1}. ${option}`).join("\n");
}

export function operatorOptionButtons(requestId: string, options: readonly string[]): InteractiveReply {
  return {
    blocks: [
      {
        type: "buttons",
        buttons: options.map((option, index) => ({
          label: option,
          value: `${OPERATOR_CHOICE_PREFIX}:${requestId}:${index}`,
        })),
      },
    ],
  };
}

/** A pressed choice button's value, or null for anything else. */
export function parseOperatorChoiceValue(text: string | undefined): { requestId: string; index: number } | null {
  const match = /^opr:([A-Za-z0-9_-]{1,64}):(\d{1,2})$/.exec((text ?? "").trim());
  if (!match) {
    return null;
  }
  return { requestId: match[1], index: Number(match[2]) };
}

/**
 * What a written reply means for a question with choices: a number picks that
 * choice, a choice's exact text (any case) picks it, anything else stands.
 */
export function resolveOperatorChoiceAnswer(options: readonly string[] | undefined, text: string): string {
  const trimmed = text.trim();
  if (!options || options.length === 0) {
    return trimmed;
  }
  const numbered = /^(\d{1,2})[.)]?$/.exec(trimmed);
  if (numbered) {
    const index = Number(numbered[1]) - 1;
    if (index >= 0 && index < options.length) {
      return options[index];
    }
  }
  return options.find((option) => option.toLowerCase() === trimmed.toLowerCase()) ?? trimmed;
}

/** The choice whose text this is, in any case. */
function findChoice(choices: readonly string[] | undefined, text: string): string | undefined {
  const key = text.toLowerCase();
  return choices?.find((choice) => choice.toLowerCase() === key);
}
