/**
 * Letters and colors stored beside `kind: "initials"` on an avatar.
 * Checked on every write and read: an empty or invalid value on read counts as
 * automatic, never as an error. A color is only one of the twelve named pairs
 * or two `#rrggbb` hexes, never free CSS.
 *
 * Zero imports so both the runtime and the standalone UI build (`Dockerfile.ui`)
 * import this single source directly.
 */

export const INITIALS_COLOR_PAIR_NAMES = [
  "indigo",
  "violet",
  "sky",
  "emerald",
  "amber",
  "rose",
  "blue",
  "teal",
  "lime",
  "orange",
  "fuchsia",
  "stone",
] as const;

export type InitialsColorPairName = (typeof INITIALS_COLOR_PAIR_NAMES)[number];

export type InitialsColor = { kind: "pair"; name: InitialsColorPairName } | { kind: "custom"; bg: string; fg: string };

export type InitialsChoice = {
  text?: string;
  color?: InitialsColor;
};

const PAIR_NAME_SET = new Set<string>(INITIALS_COLOR_PAIR_NAMES);
const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;
const LETTER_OR_DIGIT_GRAPHEME = /^[\p{L}\p{N}]\p{M}*$/u;
const DISALLOWED_MARK = /[\uFE0E\uFE0F\p{Me}]/u;
const ALLOWED_KEYS = new Set(["text", "color", "bg", "fg"]);
const MAX_VALUE_LENGTH = 128;

const segmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

export function isInitialsColorPairName(value: unknown): value is InitialsColorPairName {
  return typeof value === "string" && PAIR_NAME_SET.has(value);
}

export function normalizeInitialsHex(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return HEX_COLOR_PATTERN.test(trimmed) ? trimmed.toLowerCase() : null;
}

export function normalizeInitialsLetters(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim().normalize("NFC");
  if (!trimmed) {
    return null;
  }
  const graphemes = segmenter ? Array.from(segmenter.segment(trimmed), (entry) => entry.segment) : Array.from(trimmed);
  if (graphemes.length < 1 || graphemes.length > 2) {
    return null;
  }
  if (graphemes.some((g) => DISALLOWED_MARK.test(g) || !LETTER_OR_DIGIT_GRAPHEME.test(g))) {
    return null;
  }
  return graphemes.join("");
}

function normalizeColor(color: unknown, bg: unknown, fg: unknown): InitialsColor | null {
  if (color !== undefined) {
    const name = typeof color === "string" ? color.trim().toLowerCase() : "";
    return isInitialsColorPairName(name) ? { kind: "pair", name } : null;
  }
  const nBg = normalizeInitialsHex(bg);
  const nFg = normalizeInitialsHex(fg);
  return nBg && nFg ? { kind: "custom", bg: nBg, fg: nFg } : null;
}

export function parseInitialsAvatarValue(raw: unknown): InitialsChoice | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_VALUE_LENGTH || !trimmed.startsWith("{")) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0 || keys.some((key) => !ALLOWED_KEYS.has(key))) {
    return null;
  }

  const text = "text" in record ? normalizeInitialsLetters(record.text) : undefined;
  if ("text" in record && !text) {
    return null;
  }
  const hasColor = "color" in record;
  const hasBg = "bg" in record;
  const hasFg = "fg" in record;
  if ((hasColor && (hasBg || hasFg)) || hasBg !== hasFg) {
    return null;
  }
  const color = hasColor || hasBg ? normalizeColor(record.color, record.bg, record.fg) : undefined;
  if ((hasColor || hasBg) && !color) {
    return null;
  }
  return text || color ? { ...(text ? { text } : {}), ...(color ? { color } : {}) } : null;
}

export function formatInitialsAvatarValue(choice: InitialsChoice | null | undefined): string | null {
  if (!choice || typeof choice !== "object") {
    return null;
  }
  const out: Record<string, string> = {};
  if (choice.text !== undefined) {
    const text = normalizeInitialsLetters(choice.text);
    if (!text) {
      return null;
    }
    out.text = text;
  }
  if (choice.color !== undefined) {
    const color =
      choice.color.kind === "pair"
        ? normalizeColor(choice.color.name, undefined, undefined)
        : choice.color.kind === "custom"
          ? normalizeColor(undefined, choice.color.bg, choice.color.fg)
          : null;
    if (!color) {
      return null;
    }
    if (color.kind === "pair") {
      out.color = color.name;
    } else {
      out.bg = color.bg;
      out.fg = color.fg;
    }
  }
  return Object.keys(out).length > 0 ? JSON.stringify(out) : null;
}

export function normalizeInitialsAvatarValue(raw: unknown): string | null {
  return formatInitialsAvatarValue(parseInitialsAvatarValue(raw));
}
