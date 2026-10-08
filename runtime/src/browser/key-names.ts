import { boundedLevenshteinDistance } from "../utils/bounded-levenshtein.js";
import { BrowserValidationError } from "./errors.js";

/**
 * The key names Playwright's keyboard accepts besides a single character: the
 * codes of its US layout, the bare modifiers and `ControlOrMeta`
 * (playwright-core 1.61.1, `usKeyboardLayout.ts` and `input.ts`). Playwright
 * matches them case-sensitively. `key-names.test.ts` pins this list against
 * the installed playwright-core, so an upgrade that changes it fails there.
 */
export const PLAYWRIGHT_NAMED_KEYS: readonly string[] = [
  "Escape",
  ...Array.from({ length: 12 }, (_, index) => `F${index + 1}`),
  "Backquote",
  ...Array.from({ length: 10 }, (_, index) => `Digit${index}`),
  "Minus",
  "Equal",
  "Backslash",
  "Backspace",
  "Tab",
  ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").map((letter) => `Key${letter}`),
  "BracketLeft",
  "BracketRight",
  "CapsLock",
  "Semicolon",
  "Quote",
  "Enter",
  "Comma",
  "Period",
  "Slash",
  "Space",
  "ShiftLeft",
  "ShiftRight",
  "ControlLeft",
  "ControlRight",
  "AltLeft",
  "AltRight",
  "AltGraph",
  "MetaLeft",
  "MetaRight",
  "ContextMenu",
  "PrintScreen",
  "ScrollLock",
  "Pause",
  "PageUp",
  "PageDown",
  "Insert",
  "Delete",
  "Home",
  "End",
  "ArrowLeft",
  "ArrowUp",
  "ArrowRight",
  "ArrowDown",
  "AudioVolumeMute",
  "AudioVolumeDown",
  "AudioVolumeUp",
  "MediaTrackNext",
  "MediaTrackPrevious",
  "MediaPlayPause",
  "NumLock",
  "NumpadDivide",
  "NumpadMultiply",
  "NumpadSubtract",
  "NumpadAdd",
  "NumpadDecimal",
  "NumpadEnter",
  ...Array.from({ length: 10 }, (_, index) => `Numpad${index}`),
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "ControlOrMeta",
];

/** What agents commonly write for a key, lower-cased, to Playwright's name. */
const KEY_ALIASES: Readonly<Record<string, string>> = {
  esc: "Escape",
  return: "Enter",
  del: "Delete",
  spacebar: "Space",
  pgup: "PageUp",
  pgdn: "PageDown",
  ctrl: "Control",
  cmd: "Meta",
  command: "Meta",
  opt: "Alt",
  option: "Alt",
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
};

const NAMED_KEY_BY_LOWER = new Map<string, string>([
  ...PLAYWRIGHT_NAMED_KEYS.map((name) => [name.toLowerCase(), name] as const),
  ...Object.entries(KEY_ALIASES),
]);

const KEY_SPELLING_HINT =
  "Name keys as Playwright does: Escape, Enter, Tab, Backspace, Delete, Space, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, " +
  'PageUp, PageDown, Home, End, F1 to F12, a single character, or a chord joined with "+" such as Control+A ' +
  "(modifiers Shift, Control, Alt and Meta).";

/** A single character Playwright's US layout can press: printable ASCII, or a line break. */
function isPressableCharacter(token: string): boolean {
  if (token.length !== 1) {
    return false;
  }
  const code = token.charCodeAt(0);
  return (code >= 0x20 && code <= 0x7e) || token === "\n" || token === "\r";
}

/**
 * Split a chord the way Playwright's `keyboard.press` does: a "+" separates
 * keys only after a key has started, so "Control++" is Control and "+".
 */
function splitChord(key: string): string[] {
  const tokens: string[] = [];
  let building = "";
  for (const char of key) {
    if (char === "+" && building) {
      tokens.push(building);
      building = "";
    } else {
      building += char;
    }
  }
  tokens.push(building);
  return tokens;
}

function nearestKeyName(token: string): string | undefined {
  const lower = token.toLowerCase();
  const maxDistance = lower.length >= 5 ? 2 : 1;
  let best: { name: string; distance: number } | undefined;
  for (const [candidate, name] of NAMED_KEY_BY_LOWER) {
    const distance = boundedLevenshteinDistance(lower, candidate, maxDistance);
    if (distance !== null && (!best || distance < best.distance)) {
      best = { name, distance };
    }
  }
  return best?.name;
}

function resolveKeyToken(token: string, whole: string): string {
  // A lone space is the Space key; anything longer is trimmed ("ctrl + a").
  const trimmed = token.trim() || token;
  if (isPressableCharacter(trimmed)) {
    return trimmed;
  }
  const named = NAMED_KEY_BY_LOWER.get(trimmed.toLowerCase());
  if (named) {
    return named;
  }
  const where = trimmed === whole ? "" : ` in "${whole}"`;
  if (!trimmed) {
    throw new BrowserValidationError(`Key "${whole}" has an empty part. ${KEY_SPELLING_HINT}`);
  }
  const nearest = nearestKeyName(trimmed);
  const suggestion = nearest ? ` Did you mean "${nearest}"?` : "";
  throw new BrowserValidationError(`Unknown key "${trimmed}"${where}.${suggestion} ${KEY_SPELLING_HINT}`);
}

/**
 * The key or chord an agent asked for, in Playwright's spelling: common
 * aliases (ESC, Return, Del, Ctrl, Cmd, Option, PgDn, ...) and any casing of a
 * named key map to the name Playwright knows, inside chords too ("ctrl+a" is
 * "Control+a"). A key Playwright would not know is refused here, naming the
 * accepted spelling, before anything reaches the page: Playwright presses a
 * chord's modifiers before it resolves the last key, so an unknown last key
 * would leave them held down.
 */
export function normalizePressKey(raw: string): string {
  const whole = raw.trim();
  if (!whole) {
    throw new BrowserValidationError("key is required");
  }
  return splitChord(whole)
    .map((token) => resolveKeyToken(token, whole))
    .join("+");
}
