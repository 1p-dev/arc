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
 * A question may carry the asker's recommendation: one of the options, or a
 * short line of its own that becomes a choice too. It is shown first, marked
 * `✓`. Showing it first moves no button's value: the index in a value is the
 * choice's place among the answers (`operatorChoiceAnswers`), not on screen.
 *
 * After the choices, a question asked from a chat carries one more button,
 * "Explain more", added here so no asker can leave it off (Frank, 26 Nov
 * 2026). Its value is `opx:<requestId>`, a prefix of its own, so a press on it
 * is never read as a choice: it answers nothing, and asks the chat that asked
 * to explain the question (`explainOperatorRequest`). A channel without
 * buttons gets no such line, because a reply there is an answer.
 *
 * Pure functions: the registry and the inbound hook share them.
 */

import {
  isAllowedChoiceIcon,
  normaliseChoiceColour,
  normaliseChoiceIcon,
  type ChoiceColour,
} from "../../canon/lucide-icons.js";
import type { InteractiveButtonStyle, InteractiveReply, InteractiveReplyButton } from "../../interactive/payload.js";
import { MAX_INBOX_OPTION_EFFECT_LENGTH } from "./entry-fields.js";

/** Optional per-option presentation metadata stored inside the `options` JSON column. */
export type OperatorOptionMeta = {
  icon?: string;
  colour?: ChoiceColour;
};

/** One choice as a caller may pass it: a plain label string or an object with optional effect, icon, and colour. */
export type OperatorOptionInput =
  | string
  | {
      label: string;
      effect?: string;
      icon?: string;
      colour?: string;
    };

/** Small Telegram emoji map for common Lucide choice icons. */
export const TELEGRAM_ICON_EMOJI: Readonly<Record<string, string>> = Object.freeze({
  check: "✅",
  x: "❌",
  rocket: "🚀",
  "trash-2": "🗑",
  "eye-off": "🙈",
  pause: "⏸",
  play: "▶",
});

/**
 * Map Arc choice tones onto Telegram's natively supported inline button styles.
 * Telegram supports `primary`, `success`, and `danger`; other tones use no style.
 */
export function choiceColourToTelegramButtonStyle(
  colour: ChoiceColour | undefined,
): InteractiveButtonStyle | undefined {
  if (colour === "brand") {
    return "primary";
  }
  if (colour === "success" || colour === "danger") {
    return colour;
  }
  return undefined;
}

/** The button value prefix. Short: Telegram caps a button's data at 64 bytes. */
export const OPERATOR_CHOICE_PREFIX = "opr";

/** The "Explain more" button's value prefix: its own, never a choice's, and as short. */
export const OPERATOR_EXPLAIN_PREFIX = "opx";

/**
 * The only words the runtime itself puts on a question, which otherwise
 * carries symbols alone (the reply mark, the recommended choice's mark): Frank
 * asked for the button by this name (26 Nov 2026).
 */
const OPERATOR_EXPLAIN_LABEL = "Explain more";

const MAX_OPTIONS = 10;
const MAX_OPTION_LENGTH = 60;

/** The longest recommendation an asker may give: a short line, as it is drawn as a button. */
export const MAX_RECOMMENDATION_LENGTH = 80;

/** Put before the recommended choice: a symbol, so it reads the same in every language. */
const RECOMMENDED_CHOICE_MARK = "✓ ";

/** Discord refuses a button whose label is longer. */
const MAX_BUTTON_LABEL = 80;

/** Trimmed, de-duplicated, at most ten, each short enough to be a button. Undefined for fewer than two. */
export function normaliseOperatorOptions(options: readonly unknown[] | undefined): string[] | undefined {
  const parsed = normaliseOperatorOptionsWithEffects(options);
  return parsed.ok ? parsed.options : undefined;
}

export type NormalisedOperatorOptionsResult =
  | {
      ok: true;
      options?: string[];
      optionEffects?: Record<string, string>;
      optionMeta?: Record<string, OperatorOptionMeta>;
      optionWarnings?: string[];
    }
  | { ok: false; error: string; message: string };

/**
 * Normalise choices supplied as plain strings or `{ label, effect?, icon?, colour? }`
 * objects. Returns the deduplicated plain label array (preserving existing channel/UI
 * contracts) plus any per-option `effect`, validated `icon`/`colour` metadata, and
 * non-fatal warnings for unknown/reserved icons or unsupported colours.
 */
export function normaliseOperatorOptionsWithEffects(
  options: readonly unknown[] | undefined,
): NormalisedOperatorOptionsResult {
  if (!Array.isArray(options)) {
    return { ok: true };
  }
  const seen = new Set<string>();
  const out: string[] = [];
  const effects: Record<string, string> = {};
  const meta: Record<string, OperatorOptionMeta> = {};
  const warnings: string[] = [];
  for (const option of options) {
    let rawLabel: unknown;
    let rawEffect: unknown;
    let rawIcon: unknown;
    let rawColour: unknown;
    if (typeof option === "string") {
      rawLabel = option;
    } else if (option && typeof option === "object" && !Array.isArray(option)) {
      const record = option as Record<string, unknown>;
      rawLabel = record.label;
      rawEffect = record.effect;
      rawIcon = record.icon;
      rawColour = record.colour !== undefined ? record.colour : record.color;
    } else {
      continue;
    }
    if (typeof rawLabel !== "string") {
      continue;
    }
    const trimmed = rawLabel.trim().slice(0, MAX_OPTION_LENGTH);
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) {
      continue;
    }
    if (rawEffect !== undefined) {
      if (typeof rawEffect !== "string") {
        return {
          ok: false,
          error: "invalid_option_effect",
          message: `effect for option "${trimmed}" must be a string.`,
        };
      }
      const effect = rawEffect
        .replace(/\\r\\n|\\n|\\r|\\t/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      if (effect.length > MAX_INBOX_OPTION_EFFECT_LENGTH) {
        return {
          ok: false,
          error: "option_effect_too_long",
          message: `option effect must be at most ${MAX_INBOX_OPTION_EFFECT_LENGTH} characters.`,
        };
      }
      if (effect) {
        effects[trimmed] = effect;
      }
    }
    const iconCheck = normaliseChoiceIcon(rawIcon);
    if (iconCheck.warning) {
      warnings.push(iconCheck.warning);
    }
    const colourCheck = normaliseChoiceColour(rawColour);
    if (colourCheck.warning) {
      warnings.push(colourCheck.warning);
    }
    if (iconCheck.icon || colourCheck.colour) {
      meta[trimmed] = {
        ...(iconCheck.icon ? { icon: iconCheck.icon } : {}),
        ...(colourCheck.colour ? { colour: colourCheck.colour } : {}),
      };
    }
    seen.add(key);
    out.push(trimmed);
    if (out.length === MAX_OPTIONS) {
      break;
    }
  }
  if (out.length < 2) {
    return {
      ok: true,
      ...(warnings.length > 0 ? { optionWarnings: warnings } : {}),
    };
  }
  return {
    ok: true,
    options: out,
    ...(Object.keys(effects).length > 0 ? { optionEffects: effects } : {}),
    ...(Object.keys(meta).length > 0 ? { optionMeta: meta } : {}),
    ...(warnings.length > 0 ? { optionWarnings: warnings } : {}),
  };
}

/**
 * Serialize options + optional icon/colour metadata into the existing
 * `operator_requests.options` JSON column without a schema migration.
 * Plain options stay plain strings so existing rows and readers stay identical;
 * options with an icon or colour are stored as `{ label, icon?, colour? }`.
 */
export function serializeStoredOperatorOptions(
  options: readonly string[] | undefined,
  optionMeta?: Readonly<Record<string, OperatorOptionMeta>>,
): string | null {
  if (!options || options.length === 0) {
    return null;
  }
  if (!optionMeta || Object.keys(optionMeta).length === 0) {
    return JSON.stringify(options);
  }
  const encoded = options.map((label) => {
    const meta = optionMeta[label];
    if (!meta || (!meta.icon && !meta.colour)) {
      return label;
    }
    return {
      label,
      ...(meta.icon ? { icon: meta.icon } : {}),
      ...(meta.colour ? { colour: meta.colour } : {}),
    };
  });
  return JSON.stringify(encoded);
}

/**
 * Hydrate the `operator_requests.options` JSON column (either legacy `string[]`
 * or mixed `(string | { label, icon?, colour? })[]`) into plain label strings
 * plus optional `optionMeta` keyed by label.
 */
export function parseStoredOperatorOptions(raw: string | null | undefined): {
  options?: string[];
  optionMeta?: Record<string, OperatorOptionMeta>;
} {
  if (typeof raw !== "string" || !raw) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return {};
    }
    const labels: string[] = [];
    const meta: Record<string, OperatorOptionMeta> = {};
    for (const item of parsed) {
      if (typeof item === "string") {
        if (item) {
          labels.push(item);
        }
        continue;
      }
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const record = item as Record<string, unknown>;
        const label = typeof record.label === "string" ? record.label : "";
        if (!label) {
          continue;
        }
        labels.push(label);
        const iconRaw = typeof record.icon === "string" ? record.icon.trim().toLowerCase() : undefined;
        const icon = iconRaw && isAllowedChoiceIcon(iconRaw) ? iconRaw : undefined;
        const colourCheck = record.colour !== undefined ? normaliseChoiceColour(record.colour) : {};
        const colour = colourCheck.warning ? undefined : colourCheck.colour;
        if (icon || colour) {
          meta[label] = {
            ...(icon ? { icon } : {}),
            ...(colour ? { colour } : {}),
          };
        }
      }
    }
    if (labels.length === 0) {
      return {};
    }
    return {
      options: labels,
      ...(Object.keys(meta).length > 0 ? { optionMeta: meta } : {}),
    };
  } catch {
    return {};
  }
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

/**
 * Every answer a choice button can give, in a fixed order: the options, then a
 * recommendation that is not one of them. A button's value names a place in
 * this list, so putting the recommended choice first changes no button's answer.
 */
export function operatorChoiceAnswers(options: readonly string[] | undefined, recommendation?: string): string[] {
  const answers = [...(options ?? [])];
  if (recommendation && !findChoice(answers, recommendation)) {
    answers.push(recommendation);
  }
  return answers;
}

/** One choice as a channel shows it. */
type OperatorChoice = {
  /** What the button or the numbered line says; the recommended choice is marked. */
  label: string;
  /** What choosing it answers. */
  answer: string;
  /** Its place in `operatorChoiceAnswers`, which its button's value names. */
  index: number;
};

/**
 * A question's choices in the order a channel shows them: the recommended one
 * first and marked, then the others in their order. Empty when the question has
 * neither options nor a recommendation.
 */
function orderedOperatorChoices(options: readonly string[] | undefined, recommendation?: string): OperatorChoice[] {
  const answers = operatorChoiceAnswers(options, recommendation);
  const choices = answers.map((answer, index) => ({ label: answer, answer, index }));
  const recommended = recommendation ? findChoice(answers, recommendation) : undefined;
  const first = choices.find((choice) => choice.answer === recommended);
  if (!first) {
    return choices;
  }
  return [
    { ...first, label: `${RECOMMENDED_CHOICE_MARK}${first.answer}` },
    ...choices.filter((choice) => choice !== first),
  ];
}

/** A question's choices as a channel shows them, in that order: the recommended one first and marked. */
export function operatorChoiceLabels(options: readonly string[] | undefined, recommendation?: string): string[] {
  return orderedOperatorChoices(options, recommendation).map((choice) => choice.label);
}

export function numberedOperatorOptions(options: readonly string[] | undefined, recommendation?: string): string {
  return orderedOperatorChoices(options, recommendation)
    .map((choice, place) => `${place + 1}. ${choice.label}`)
    .join("\n");
}

/**
 * A question's buttons: its choices, the recommended one first, then "Explain
 * more" last when `explain` says a press can reach a chat
 * (`operatorRequestExplainable`), with or without choices.
 *
 * When `channel === "telegram"` and `optionMeta` carries an icon or colour,
 * buttons get a small emoji prefix for common icons and a native Telegram
 * button style where supported (`brand` -> `primary`, `success`, `danger`).
 * Other channels are left unchanged.
 */
export function operatorOptionButtons(
  requestId: string,
  options: readonly string[] | undefined,
  recommendation?: string,
  opts: {
    explain?: boolean;
    optionMeta?: Readonly<Record<string, OperatorOptionMeta>>;
    channel?: string;
  } = {},
): InteractiveReply {
  const isTelegram = opts.channel?.trim().toLowerCase() === "telegram";
  const buttons: InteractiveReplyButton[] = orderedOperatorChoices(options, recommendation).map((choice) => {
    let displayLabel = choice.label;
    let style: InteractiveButtonStyle | undefined;
    if (isTelegram && opts.optionMeta) {
      const meta = opts.optionMeta[choice.answer];
      const emoji = meta?.icon ? TELEGRAM_ICON_EMOJI[meta.icon] : undefined;
      if (emoji) {
        displayLabel = choice.label.startsWith(RECOMMENDED_CHOICE_MARK)
          ? `${RECOMMENDED_CHOICE_MARK}${emoji} ${choice.answer}`
          : `${emoji} ${choice.label}`;
      }
      style = choiceColourToTelegramButtonStyle(meta?.colour);
    }
    return {
      label: buttonLabel(displayLabel),
      value: `${OPERATOR_CHOICE_PREFIX}:${requestId}:${choice.index}`,
      ...(style ? { style } : {}),
    };
  });
  if (opts.explain) {
    buttons.push({ label: OPERATOR_EXPLAIN_LABEL, value: `${OPERATOR_EXPLAIN_PREFIX}:${requestId}` });
  }
  return { blocks: [{ type: "buttons", buttons }] };
}

function buttonLabel(label: string): string {
  return label.length > MAX_BUTTON_LABEL ? `${label.slice(0, MAX_BUTTON_LABEL - 1)}…` : label;
}

/** A pressed choice button's value, or null for anything else. */
export function parseOperatorChoiceValue(text: string | undefined): { requestId: string; index: number } | null {
  const match = /^opr:([A-Za-z0-9_-]{1,64}):(\d{1,2})$/.exec((text ?? "").trim());
  if (!match) {
    return null;
  }
  return { requestId: match[1], index: Number(match[2]) };
}

/** A pressed "Explain more" button's value, or null for anything else: a request id short enough for 64 bytes. */
export function parseOperatorExplainValue(text: string | undefined): { requestId: string } | null {
  const match = /^opx:([A-Za-z0-9_-]{1,60})$/.exec((text ?? "").trim());
  return match ? { requestId: match[1] } : null;
}

/**
 * What a written reply means for a question with choices: a number picks the
 * choice shown at that place (the recommended one is first), a choice's exact
 * text (any case) picks it, anything else stands.
 */
export function resolveOperatorChoiceAnswer(
  options: readonly string[] | undefined,
  text: string,
  recommendation?: string,
): string {
  const trimmed = text.trim();
  const choices = orderedOperatorChoices(options, recommendation);
  if (choices.length === 0) {
    return trimmed;
  }
  const numbered = /^(\d{1,2})[.)]?$/.exec(trimmed);
  if (numbered) {
    const place = Number(numbered[1]) - 1;
    if (place >= 0 && place < choices.length) {
      return choices[place].answer;
    }
  }
  return findChoice(operatorChoiceAnswers(options, recommendation), trimmed) ?? trimmed;
}

/** The choice whose text this is, in any case. */
function findChoice(choices: readonly string[] | undefined, text: string): string | undefined {
  const key = text.toLowerCase();
  return choices?.find((choice) => choice.toLowerCase() === key);
}
