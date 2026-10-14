/**
 * A press on an Adaptive Card button (`Action.Submit`), which reaches the bot
 * as a message with no text and the button's data as `activity.value`.
 */

import { LEGACY_MSTEAMS_BUTTON_VALUE_KEYS } from "player-one/plugin-sdk/interactive-runtime";

/** The data key a button Player One renders carries its value under (`buttons.ts`). */
export const MSTEAMS_BUTTON_VALUE_KEY = "playerOneButton";

/** Longest press text passed on: a card's data is the presser's to fill. */
const MAX_PRESS_TEXT = 4000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * What a press says, as the text of an inbound message: the value of a
 * button Player One rendered (an operator question's `opr:...`, an approval's
 * `exa:...`, an agent's button), a bare string value as it is, or else the
 * card's data as compact JSON, Teams' own `msteams` key left out. Nothing
 * when the press carries nothing.
 */
export function resolveMSTeamsCardPressText(value: unknown): string | undefined {
  if (typeof value === "string") {
    const text = value.trim();
    return text ? text.slice(0, MAX_PRESS_TEXT) : undefined;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  // Teams stores a card with its message, so a button posted before the
  // rename comes back under its old key (operator ruling 45).
  for (const key of [MSTEAMS_BUTTON_VALUE_KEY, ...LEGACY_MSTEAMS_BUTTON_VALUE_KEYS]) {
    const own = value[key];
    if (typeof own === "string" && own.trim()) {
      return own.trim().slice(0, MAX_PRESS_TEXT);
    }
  }
  const { msteams: _teams, ...data } = value;
  if (Object.keys(data).length === 0) {
    return undefined;
  }
  try {
    return JSON.stringify(data).slice(0, MAX_PRESS_TEXT);
  } catch {
    return undefined;
  }
}
